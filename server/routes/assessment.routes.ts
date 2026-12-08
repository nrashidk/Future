import type { Express } from "express";
import { randomBytes } from "crypto";
import { staffMayReadAssessment, recordStaffReportView } from "../utils/staffReportAccess";
import { storage } from "../storage";
import { isAuthenticated } from "../auth";
import { insertAssessmentSchema, type InsertAssessment } from "@shared/schema";
import { z } from "zod";
import { calculateRiasecScores } from "../questionBanks/riasec";
import { normalizeSubjects } from "../utils/subjects";
import { validatePromptInputFields } from "../utils/assessmentValidation";
import { sanitizeRequestBody } from "../utils/sanitize";
import { printTokenAuthorizes, mintGuestRecoveryToken } from "../utils/printToken";
import { ageOnDate, toDateOnlyString } from "@shared/dateOfBirth";
import { toCanonicalGrade } from "@shared/grade";
import { isAllowedStudentAge, AGE_OUT_OF_RANGE_MESSAGE } from "@shared/studentAge";
import { FREE_ASSESSMENT_CAP, isFreeTierCapReached } from "@shared/assessmentLimits";
import { assessmentIsChildOwned } from "@shared/childOwnership";
import { guestAssessmentExpiresAt, GUEST_COOKIE_MAX_AGE_MS } from "@shared/guestAssessmentExpiry";
import { withholdGuestIdentity } from "@shared/guestIdentity";
import { sweepExpiredGuestAssessmentsIfDue } from "../services/guestAssessmentExpiry";
import { sendGuestReportRecoveryEmail } from "../services/email";
import { recoveryEmailLimiter, guestAssessmentLimiter } from "../middleware/rateLimiter.middleware";

/**
 * Normalize assessment payload before validation
 * - Promotes educationLevel → grade for backwards compatibility
 * - Normalizes favorite subjects to canonical quiz subjects
 * - Returns { normalized: data } on success or { error: message } on validation failure
 */
export function normalizeAssessmentPayload(body: any): { normalized?: any; error?: string } {
  const normalized = { ...body };
  
  // Handle educationLevel → grade migration with coercion and conflict detection
  if (normalized.educationLevel && !normalized.grade) {
    console.log(`[Normalization] Promoting educationLevel → grade: ${normalized.educationLevel}`);
    normalized.grade = String(normalized.educationLevel).trim();
    delete normalized.educationLevel;
  } else if (normalized.educationLevel && normalized.grade) {
    // Both fields present - coerce to strings and compare
    const educationLevelNorm = String(normalized.educationLevel).trim();
    const gradeNorm = String(normalized.grade).trim();
    
    if (educationLevelNorm !== gradeNorm) {
      return {
        error: `Conflicting grade fields: educationLevel (${normalized.educationLevel}) does not match grade (${normalized.grade}). Please provide only one.`
      };
    }
    console.log(`[Normalization] Removing duplicate educationLevel field (matches grade: ${normalized.grade})`);
    delete normalized.educationLevel;
  }
  
  // ONE STORED FORMAT FOR A STUDENT'S GRADE. The form sends 'grade12', but the
  // route accepted any string, so a client sending '12' stored '12' beside the
  // same account's 'grade12' rows (seen on ali.ali, 2026-11-15). Readers are
  // tolerant (gradeToNumber), but a same-grade comparison is not, and it is
  // the comparison the repeat rule makes. A value that does not name one
  // supported grade is left as sent; validation downstream decides.
  if (normalized.grade !== undefined && normalized.grade !== null) {
    const canonical = toCanonicalGrade(normalized.grade);
    if (canonical) normalized.grade = canonical;
  }

  // Normalize favorite subjects to canonical quiz subjects
  if (normalized.favoriteSubjects && Array.isArray(normalized.favoriteSubjects)) {
    const originalSubjects = [...normalized.favoriteSubjects];
    normalized.favoriteSubjects = normalizeSubjects(normalized.favoriteSubjects);
    
    // Log normalization for debugging
    if (JSON.stringify(originalSubjects) !== JSON.stringify(normalized.favoriteSubjects)) {
      console.log(`[Normalization] Subjects normalized: ${originalSubjects.join(', ')} → ${normalized.favoriteSubjects.join(', ')}`);
    }
  }
  
  return { normalized };
}

/**
 * The six assessment fields a school states on its students' behalf.
 *
 * `age` was absent from this list until organization_members.date_of_birth
 * existed. The reason it was absent is worth keeping, because it is the reason
 * it is here now: migration 014:29-38 recorded that student_age was nullable,
 * excluded from the demographics CHECK and NULL on every row, with "no form has
 * ever collected it and there is no DOB column to derive it from" — so there was
 * no school-side value to lock to, and inventing one would have put a fabricated
 * age in a minor's record. Migration 015 added that column.
 *
 * age is UNLIKE the other five in one respect: it is DERIVED, not copied. The
 * school states a date of birth; the age is computed from it at the moment the
 * assessment is created and stored on the row. That is the whole point of
 * replacing student_age — an age is wrong within twelve months of being written,
 * a birth date is not.
 */
export const SCHOOL_OWNED_ASSESSMENT_FIELDS = ['name', 'grade', 'gender', 'age', 'countryId', 'curriculum'] as const;

type SchoolOwnedField = typeof SCHOOL_OWNED_ASSESSMENT_FIELDS[number];

/**
 * What to call a school-owned field when telling a student what their school has
 * not recorded.
 *
 * Only `age` needs one, and it needs it badly: the school does not hold an age,
 * it holds a DATE OF BIRTH, and "your school has no age on record" sends an
 * admin looking for a field that does not exist on their form. The other five
 * names read correctly as they are.
 */
const SCHOOL_OWNED_FIELD_LABELS: Partial<Record<SchoolOwnedField, string>> = {
  age: 'date of birth',
};

const describeMissingFields = (missing: SchoolOwnedField[]): string =>
  missing.map(f => SCHOOL_OWNED_FIELD_LABELS[f] ?? f).join(' and ');

/**
 * Decide what a school's rows say about the fields this PATCH is touching.
 *
 * Pure so the rule can be tested without a database or a mounted route; the
 * caller owns the lookups and the response. Returns the values to write and the
 * fields the school could not supply.
 *
 * FAILS CLOSED. A field the school owns but has no value for is reported in
 * `missing`, never left as the student's own input — the previous behaviour let
 * the student's value win precisely when the school's was unavailable.
 *
 * `organization` may be null when the payload touches none of the two fields it
 * owns; countryId/curriculum are only ever reported missing if the payload
 * actually names them, so passing null to save a query cannot manufacture a
 * failure.
 */
export function resolveSchoolOwnedFields(
  updateData: Record<string, unknown>,
  member: {
    studentName?: string | null;
    studentGender?: string | null;
    grade?: string | null;
    dateOfBirth?: string | null;
  },
  organization: { countryId?: string | null; curriculum?: string | null } | null | undefined,
  asOf: string,
): { overrides: Partial<Record<SchoolOwnedField, unknown>>; missing: SchoolOwnedField[] } {
  const schoolValues: Record<SchoolOwnedField, unknown> = {
    name: member.studentName,
    grade: member.grade,
    gender: member.studentGender,
    // DERIVED, not copied — the only one of the six that is. ageOnDate returns
    // null for a member with no date of birth, which falls into the same
    // `missing` branch below as a null name, so a school that has not recorded a
    // DOB fails closed exactly like a school with no curriculum.
    //
    // `asOf` is a PARAMETER rather than this function reading the clock, which
    // is shared/dateOfBirth.ts's contract and matters more here than anywhere
    // else: this value is written to assessments.age and never recomputed, so
    // "as of when" is the difference between an age snapshot and a wrong number.
    age: ageOnDate(member.dateOfBirth, asOf),
    countryId: organization?.countryId,
    curriculum: organization?.curriculum,
  };

  const overrides: Partial<Record<SchoolOwnedField, unknown>> = {};
  const missing: SchoolOwnedField[] = [];

  for (const field of SCHOOL_OWNED_ASSESSMENT_FIELDS) {
    if (updateData[field] === undefined) continue;
    const value = schoolValues[field];
    // An empty string is as unusable as null here: it satisfies a NOT NULL while
    // still failing every downstream `!assessment.grade` check.
    // age is a number, so only the null/undefined arms apply to it — ageOnDate
    // returns null rather than 0 or NaN for anything it cannot derive, so there
    // is no falsy-but-valid value to guard against here.
    if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
      missing.push(field);
    } else {
      overrides[field] = value;
    }
  }

  return { overrides, missing };
}

/**
 * Decide what a parent-registers account's child_profiles row says about the
 * fields this write is touching — the same rule as resolveSchoolOwnedFields,
 * for a population with no organization to split the six fields across.
 *
 * A SEPARATE FUNCTION, NOT A REUSE OF resolveSchoolOwnedFields, even though
 * the loop body is identical. The two populations' data lives in different
 * shapes (organizationMembers + organizations, two rows; child_profiles, one
 * row) and resolveSchoolOwnedFields is tested and load-bearing for schools
 * today — changing its signature to accommodate a second source is a large
 * diff for a six-line loop. If the two are ever unified, that is its own
 * deliberate refactor, not a side effect of adding this population.
 *
 * FAILS CLOSED, identically: a field the child profile owns but has no usable
 * value for is reported in `missing`, never left as the caller's own input.
 */
export function resolveChildOwnedFields(
  updateData: Record<string, unknown>,
  child: {
    name?: string | null;
    gender?: string | null;
    grade?: string | null;
    dateOfBirth?: string | null;
    countryId?: string | null;
    curriculum?: string | null;
  },
  asOf: string,
): { overrides: Partial<Record<SchoolOwnedField, unknown>>; missing: SchoolOwnedField[] } {
  const childValues: Record<SchoolOwnedField, unknown> = {
    name: child.name,
    grade: child.grade,
    gender: child.gender,
    // DERIVED, not copied — same reasoning as resolveSchoolOwnedFields: a
    // birth date recorded once at registration, not a re-typed age.
    age: ageOnDate(child.dateOfBirth, asOf),
    countryId: child.countryId,
    curriculum: child.curriculum,
  };

  const overrides: Partial<Record<SchoolOwnedField, unknown>> = {};
  const missing: SchoolOwnedField[] = [];

  for (const field of SCHOOL_OWNED_ASSESSMENT_FIELDS) {
    if (updateData[field] === undefined) continue;
    const value = childValues[field];
    if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
      missing.push(field);
    } else {
      overrides[field] = value;
    }
  }

  return { overrides, missing };
}

/**
 * Whether userId is entitled to premium assessment data — RIASEC/CVQ scoring
 * and assessmentType: 'premium'. Checked fresh from the DB on every call,
 * never inferred from the request body's shape and never from the
 * response-only `user.isPremium` decoration auth.routes.ts adds for school
 * students (`:54`, never persisted to users.isPremium).
 *
 * isSchoolUser and isPremiumUser are checked INDEPENDENTLY, not one derived
 * from the other. A school student's users.isPremium column is false —
 * createUserWithCredentials never sets it — because school membership is its
 * own entitlement (the school already paid); checking only users.isPremium
 * would silently break every school student's RIASEC/CVQ save. This is the
 * same bug class resolveQuizTier (quiz.routes.ts:120) already fixed once for
 * the quiz distribution — reintroducing it here, one file over, is exactly
 * the regression to avoid.
 *
 * A userId of null (a guest) is never entitled, by construction: there is no
 * organizationMembers row and no users row to check.
 */
export async function isEntitledForPremiumAssessment(userId: string | null): Promise<boolean> {
  if (!userId) return false;
  const [orgMember, account] = await Promise.all([
    storage.getOrganizationMemberByUserId(userId),
    storage.getUser(userId),
  ]);
  return orgMember?.role === 'student' || !!account?.isPremium;
}

export function registerAssessmentRoutes(app: Express) {
  app.post("/api/assessments", guestAssessmentLimiter, async (req: any, res) => {
    try {
      // Sanitize user input to prevent XSS
      const sanitizedBody = sanitizeRequestBody(req.body);

      // Bound/whitelist the free-text fields that reach the LLM prompt
      // (favoriteSubjects, careerAspirations) before anything is persisted.
      // isCreate: turns on the min-3 subject rule, which applies only here.
      // The PATCH below deliberately omits it — the client auto-saves mid-edit
      // states that legitimately hold fewer. See assessmentValidation.ts.
      const promptFieldError = await validatePromptInputFields(sanitizedBody, { isCreate: true });
      if (promptFieldError) {
        return res.status(400).json({ message: promptFieldError });
      }

      // Normalize payload before validation
      const normalizationResult = normalizeAssessmentPayload(sanitizedBody);
      if (normalizationResult.error) {
        return res.status(400).json({ message: normalizationResult.error });
      }
      const validatedData = insertAssessmentSchema.parse(normalizationResult.normalized);

      /**
       * The curriculum must be one the country actually offers.
       *
       * It was accepted as any non-empty string, so an assessment could be
       * created for UAE with curriculum "MOE" when UAE offers "MOE National".
       * Nothing failed: the quiz query asks for (country, grade, curriculum)
       * first, finds nothing, and falls through to a pool that ignores
       * curriculum -- so the student sits a quiz drawn from a curriculum they
       * do not study, and the report is built on it. No error, no warning, in
       * any log.
       *
       * Checked here rather than in the quiz builder because this is the only
       * point where someone can still be told. By generation time the answers
       * exist and refusing would discard the student's work.
       *
       * Organization creation got the same check earlier today; this is the
       * other door into the same mismatch.
       */
      if (validatedData.countryId && validatedData.curriculum) {
        const country = await storage.getCountryById(validatedData.countryId);
        if (!country) {
          return res.status(400).json({ message: `Unknown country '${validatedData.countryId}'` });
        }
        if (country.curricula?.length && !country.curricula.includes(validatedData.curriculum)) {
          return res.status(400).json({
            message: `Curriculum '${validatedData.curriculum}' is not offered by ${country.name}. Valid options: ${country.curricula.join(", ")}`,
            code: "CURRICULUM_NOT_OFFERED",
          });
        }
      }

      // Check if user is authenticated and get userId
      const userId = req.isAuthenticated() 
        ? (req.user.userId) 
        : null;
      const isGuest = !userId;

      /**
       * THE SAME WITHHOLDING AS THE PATCH BELOW, applied at creation.
       *
       * validatedData has already been through zod; these three are nullable
       * columns, so nulling them cannot fail validation. Done here rather than
       * before `insertAssessmentSchema.parse` deliberately — the schema is the
       * contract for the SHAPE of a payload, and silently rewriting values
       * before it would make a validation error describe something the caller
       * never sent.
       */
      const identity = withholdGuestIdentity(
        { name: validatedData.name, age: validatedData.age, gender: validatedData.gender },
        isGuest,
      );
      validatedData.name = identity.name;
      validatedData.age = identity.age;
      validatedData.gender = identity.gender;

      // For guest users, generate a cryptographically secure unique guest token
      const guestToken = isGuest ? `guest_${Date.now()}_${randomBytes(16).toString('hex')}` : null;

      // Calculate RIASEC scores if responses provided, but only for an
      // entitled caller. This used to flip on payload shape alone — whether
      // riasecResponses/cvqResponses were present — trusting the client to
      // only send them when its own isPremiumFlow gate was true, with
      // nothing checking that server-side. See isEntitledForPremiumAssessment
      // above for why isSchoolUser and isPremiumUser must be checked
      // independently, and why a guest can never be entitled.
      let riasecScores = null;
      let assessmentType = 'basic';

      if (validatedData.riasecResponses || validatedData.cvqResponses) {
        const isEntitled = await isEntitledForPremiumAssessment(userId);

        if (isEntitled) {
          if (validatedData.riasecResponses) {
            try {
              riasecScores = calculateRiasecScores(validatedData.riasecResponses);
              assessmentType = 'premium';
            } catch (error) {
              console.error("Error calculating RIASEC scores:", error);
            }
          }

          if (validatedData.cvqResponses) {
            assessmentType = 'premium';
          }
        } else {
          // Silently dropped to the caller, consistent with the
          // mass-assignment defense on PATCH (:554-558 below) — but logged at
          // error level with the userId, because a legitimate premium user
          // whose session lapsed mid-assessment loses their RIASEC/CVQ
          // answers here with no other signal, and that case should be
          // observable rather than invisible. userId is null for a guest,
          // who is never entitled by construction.
          console.error(
            `[assessment POST] dropped riasec/cvq responses from unentitled caller (userId=${userId ?? 'guest'})`
          );
        }
      }

      // Locked demographic overrides, resolved from whichever row owns this
      // caller's identity — the school's (organizationMembers/organizations)
      // or, for a parent-registers account, its child_profiles row. Empty for
      // everyone else, so the spread below is a no-op for a guest or a
      // self-paid individual with no child profile.
      let lockedDemographicsValues: Partial<Record<string, unknown>> = {};
      // Set only when a school student is using a repeat their school allowed.
      let repeatPermissionToSpend: string | null = null;
      
      if (userId) {
        // MEMBERSHIP COMES FROM THE MEMBER ROW, NOT users.accountType — the last
        // of the five sites to move (14459a4, e9f8d81, 15203ec, 6fd8946).
        // organizationMembers.userId is .unique() (schema.ts:151), so the row
        // both proves membership and names the school in one query; accountType
        // is a bare text column with eight write sites, only one of which shares
        // a transaction with the member insert, and auth.ts:353 already writes a
        // value outside its own documented set.
        //
        // role === 'student', not merely "has a member row": school admins share
        // this table (schema.ts:159) and are not students of their own school.
        //
        // This also removes a query. The old code fetched the user only to read
        // accountType off it, then fetched the member row anyway.
        const orgMember = await storage.getOrganizationMemberByUserId(userId);

        // DETACHED STUDENTS CANNOT START A NEW ASSESSMENT, and this check has to
        // live here rather than fall out of the member lookup — because it does
        // not. A detached student has NO member row, so every branch below is
        // skipped, the school licence guard stops applying, and the free-tier cap
        // takes over: without this, detaching would silently GRANT the ability to
        // start fresh assessments to a cohort that just lost the consent basis
        // making processing them lawful.
        //
        // Detaching preserves READ access to the report the school paid for. It
        // is not a route to new processing, and the question of what a 13-18 year
        // old self-consenting should require is open (FOLLOWUP: "the free flow's
        // consent is a checkbox that records nothing"). Answering it by accident,
        // several hundred students at a time, is the failure this prevents.
        //
        // Checked before the membership branch so a row left behind by a partial
        // detach cannot route around it.
        const account = await storage.getUser(userId);
        if (account?.detachedAt) {
          return res.status(403).json({
            message: account.detachedFromOrganizationName
              ? `This account was separated from ${account.detachedFromOrganizationName} and can still view its existing reports, but cannot start a new assessment.`
              : "This account was separated from its school and can still view its existing reports, but cannot start a new assessment.",
            code: "ACCOUNT_DETACHED",
          });
        }

        // A SCHOOL ADMINISTRATOR DOES NOT SIT AN ASSESSMENT (owner's decision,
        // 2026-11-12). Their job is the roster. Before this the admin's own
        // navigation offered "Assessment" and the student form asked the
        // ADMIN for a name, age, grade and gender — and what they created was
        // an assessment belonging to an adult staff member, outside the
        // school's licence pool, in a product whose reports are about 13-18
        // year olds. Read from the member ROW for the same reason the student
        // test below is. Creation only: an assessment an admin already made
        // stays readable.
        if (orgMember?.role === 'admin') {
          return res.status(403).json({
            message: "School administrators manage students and do not take the assessment.",
            code: "SCHOOL_ADMIN_NO_ASSESSMENT",
          });
        }

        if (orgMember?.role === 'student') {
          /**
           * LICENCE GUARD — does the school's pool still have something to
           * spend?
           *
           * This used to ask a different question: "has this student ever
           * finished one?" That capped every school student at a single
           * assessment for life, with nothing anywhere able to reset it, so a
           * school could never buy a second year for a student it had already
           * assessed. The cap was the reason multi-year progression worked for
           * everyone except the population it was built for.
           *
           * Now the licence belongs to the POOL, not to the student. A student
           * may sit as many assessments as their school is willing to fund,
           * one licence each, and the only question at create time is whether
           * the pool has capacity left.
           *
           * ADVISORY HERE, AUTHORITATIVE AT GENERATION. Nothing is spent by
           * creating an assessment -- the charge happens when the report is
           * generated. This check exists so a student is not walked through a
           * whole assessment that cannot be paid for at the end; the generation
           * transaction is what actually enforces the balance.
           *
           * The old "fail-open on a missing orgMember row" caveat is gone with
           * the accountType test that created it: the row IS the membership test
           * now, so its absence means "not a school student" rather than "a
           * school student we failed to look up".
           */

          /**
           * REPEATING A GRADE IS THE SCHOOL'S DECISION (owner, 2026-11-12).
           *
           * A student who already has a charged report for the grade they are
           * in may start another only if their school has allowed it — one
           * permission, one attempt, cleared below when the assessment is
           * created. Before this the pool was the only limit, so one student
           * could spend every licence a school held. A new grade is not a
           * repeat and is untouched: hasConsumedLicenseForGrade compares the
           * grade on the ledger with the school's current record.
           *
           * At CREATE, like the capacity check above: nothing has been spent
           * yet and the student can still be told, before answering anything.
           */
          const isRepeat = await storage.hasConsumedLicenseForGrade(userId, orgMember.grade);
          if (isRepeat && !orgMember.repeatAllowed) {
            return res.status(403).json({
              message: "You already have a report for this grade. Ask your school if you need to take the assessment again.",
              code: "REPEAT_NOT_ALLOWED",
            });
          }
          // Spent only by an actual repeat: a permission granted early is not
          // used up by the student's first assessment.
          repeatPermissionToSpend = isRepeat ? orgMember.id : null;

          /**
           * A LICENCE MUST BE ALLOCATED TO THIS STUDENT (owner, 2026-12-08).
           * The school allocates; the licence is used when the report is
           * generated. After the repeat check, whose answer is more specific.
           * A student who already has an unfinished assessment may start over
           * without one (their school may have revoked it mid-way): starting
           * costs nothing, and the report is refused until one is allocated.
           */
          if (!orgMember.licenceAllocatedAt) {
            const schoolRow = await storage.getOrganizationById(orgMember.organizationId);
            if (!schoolRow?.isUnlimitedLicenses && !(await storage.hasUnfinishedAssessment(userId))) {
              return res.status(403).json({
                message: "No licence is allocated to you yet. Contact your school admin to allocate one.",
                code: "NO_LICENCE_ALLOCATED",
              });
            }
          }

          // ALL FIVE SCHOOL-OWNED FIELDS, not just curriculum. This inherited
          // curriculum alone and accepted name, grade, gender and countryId from
          // the client, leaving the PATCH lock (14459a4) to correct them on the
          // next save — which made that lock optional: a caller that POSTs and
          // never PATCHes keeps its own demographics permanently. Resolving them
          // here means the row is created correct rather than repaired later.
          const organization = await storage.getOrganizationById(orgMember.organizationId);

          // Every field counts as touched, unlike on PATCH, where the resolver
          // only considers what the payload names. A create writes the whole row:
          // a field the client omitted must still come from the school rather
          // than being left null for the first PATCH to fill in.
          const requested: Record<string, unknown> = {};
          for (const field of SCHOOL_OWNED_ASSESSMENT_FIELDS) {
            requested[field] = (validatedData as Record<string, unknown>)[field] ?? null;
          }

          // The reference date for the derived age is TODAY, because that is the
          // day this assessment is being created. This is the one and only place
          // an age is computed from a date of birth for a school student; the
          // PATCH below re-derives against this row's createdAt, so it can only
          // ever reproduce the same number.
          const { overrides, missing } = resolveSchoolOwnedFields(
            requested,
            orgMember,
            organization,
            toDateOnlyString(new Date()),
          );

          // FAILS CLOSED, matching the PATCH lock. The old code fell through to
          // validatedData.curriculum — the student's own pick silently won
          // precisely when the school's value was unavailable, which is the one
          // case the inheritance exists for. name/gender/grade are guaranteed by
          // the demographics CHECK and country/curriculum by the enrolment guard
          // (549cd43), so reaching this means an invariant has already broken;
          // logged as a server error even though the response is a 4xx.
          if (missing.length > 0) {
            console.error(
              `[assessment POST] school-owned field(s) unavailable for member ${orgMember.id} ` +
                `(org ${orgMember.organizationId}): ${missing.join(', ')}`,
            );
            return res.status(400).json({
              message:
                `School setup incomplete: your school has no ${describeMissingFields(missing)} on record, ` +
                `so an assessment cannot be started. Ask your school administrator to complete ` +
                `the school's setup.`,
            });
          }

          // Silently overwritten, matching PATCH: the client is told nothing,
          // because the assessment's own steps render these read-only for a
          // school student (e9f8d81) and a mismatch means a stale form or a
          // direct API call.
          lockedDemographicsValues = overrides;
        } else {
          // A PARENT-REGISTERS ACCOUNT'S CHILD. Unconditional, unlike the PATCH
          // side (see assessmentIsChildOwned): a brand-new row cannot predate
          // the child profile that was already read back to reach this branch,
          // so there is no timestamp to compare yet — this IS the moment the
          // account's very first post-registration assessment gets created.
          const childProfile = await storage.getChildProfileByGuardianUserId(userId);

          // Fetched once here rather than separately by the payment gate and
          // the free-tier cap below — both need it, and only one of the two
          // ever runs for a given caller.
          const account = await storage.getUser(userId);

          if (childProfile) {
            /**
             * NO PAYMENT GATE HERE ANY MORE (owner, 2026-11-13). From
             * 2026-09-16 an unpaid account with a child profile was refused
             * 402 PAYMENT_REQUIRED before anything else. A parent may now
             * register a student account and stay free, so an unpaid one
             * falls through to the free cap below like any free account, and
             * is on no pool (shared/licensePool.ts) so `capacity` is null.
             */
            /**
             * THE SAME POOL CHECK THE SCHOOL BRANCH MAKES, for the same reason
             * and through the same function.
             *
             * This half was previously unmetered entirely: a purchase set the
             * account premium, and premium meant an unlimited number of
             * assessments. One payment bought as many reports as the account
             * cared to generate. assessmentLimitFor() returned Infinity and
             * said so in a comment.
             *
             * 402 rather than 403: an exhausted pool is remedied by buying
             * more, so
             * the buyer is told so rather than shown the free-cap screen.
             */
            const capacity = await storage.getLicenseCapacityForStudent(userId);
            if (capacity && !capacity.isUnlimited && capacity.totalAvailable <= 0) {
              return res.status(402).json({
                message: "You have used all your assessment licences. Purchase another to continue.",
                code: "NO_LICENCES_AVAILABLE",
              });
            }

            const requested: Record<string, unknown> = {};
            for (const field of SCHOOL_OWNED_ASSESSMENT_FIELDS) {
              requested[field] = (validatedData as Record<string, unknown>)[field] ?? null;
            }
            const { overrides, missing } = resolveChildOwnedFields(
              requested,
              childProfile,
              toDateOnlyString(new Date()),
            );

            // FAILS CLOSED. Should not happen through the only creation path
            // today — POST /api/register/parent requires all six fields — but
            // countryId/curriculum stay nullable at the column (schema.ts,
            // child_profiles), so a future write path bypassing that
            // validation must not silently fall back to the caller's own
            // input, the same invariant resolveSchoolOwnedFields enforces.
            if (missing.length > 0) {
              console.error(
                `[assessment POST] child-owned field(s) unavailable for child profile ${childProfile.id}: ${missing.join(', ')}`
              );
              return res.status(400).json({
                message: `Your account setup is incomplete: missing ${describeMissingFields(missing)}. Please contact support.`,
              });
            }

            lockedDemographicsValues = overrides;
          }

          // FREE-TIER CAP (authenticated, not a school student, NO child
          // profile). A free account may complete FREE_ASSESSMENT_CAP
          // assessments; beyond that, creation is refused here so the
          // client gets a legible rejection rather than discovering the
          // limit at generation time.
          //
          // DOES NOT APPLY TO A PARENT-REGISTERS ACCOUNT — the payment gate
          // above already returned for one that has not paid, and one that
          // has is excluded by `!account?.isPremium` below the same way any
          // other premium account is. This comment used to say the opposite
          // ("applies to a parent-registers account too, before payment");
          // that was true until the payment gate above replaced it.
          //
          // SELF-PAYING PREMIUM USERS ARE EXCLUDED. Their bound is
          // users.purchasedLicenses, a different limit that this guard must not
          // silently take over — see shared/assessmentLimits.ts. Read from the
          // users row, not from a request field and not from the response-only
          // isPremium decoration auth.routes.ts adds for school students (that
          // decoration is why quiz.routes.ts:86-105 stopped trusting the flag;
          // school students never reach this branch anyway, having a member row).
          //
          // NOT THE ONLY GUARD. This bounds how many assessments can be STARTED,
          // and completion happens elsewhere — in the generation transaction in
          // recommendations.routes.ts, which is where the authoritative check
          // lives. Two tabs opened at cap-1 both pass here; only that one keeps
          // the count exact.
          /**
           * A PREMIUM ACCOUNT WITH NO CHILD PROFILE: the same pool check the
           * two branches above make. This population bought through the public
           * checkout as an individual and was metered by nothing at all -- the
           * free cap below excludes it, and the pool lookup used to know only
           * child profiles (shared/licensePool.ts). `capacity` is null for
           * anyone not on a pool, so a superadmin and a free account pass
           * through untouched. 402, as for the parent pool.
           */
          if (!childProfile && account?.isPremium) {
            const capacity = await storage.getLicenseCapacityForStudent(userId);
            if (capacity && !capacity.isUnlimited && capacity.totalAvailable <= 0) {
              return res.status(402).json({
                message: "You have used all your assessment licences. Contact support to add more.",
                code: "NO_LICENCES_AVAILABLE",
              });
            }

            /**
             * A SECOND REPORT FOR THE SAME GRADE WARNS FIRST (owner,
             * 2026-11-16). An individual types their grade per assessment, so
             * the warning a school student sees at /assessment cannot be shown
             * before the grade is known; it is asked here, at creation, and
             * the form re-sends with `confirmRepeat: true`. A WARNING, not a
             * limit: the buyer may repeat, and it costs a licence. Seen live
             * 2026-11-15: a second Grade 12 report spent a licence silently.
             */
            const confirmRepeat = (sanitizedBody as { confirmRepeat?: unknown }).confirmRepeat === true;
            if (
              capacity &&
              !confirmRepeat &&
              (await storage.hasConsumedLicenseForCanonicalGrade(userId, validatedData.grade))
            ) {
              return res.status(409).json({
                message: "You already have a report for this grade. Taking it again uses another licence.",
                code: "SAME_GRADE_REPEAT",
              });
            }
          }

          if (!account?.isPremium) {
            const completedCount = await storage.countCompletedAssessmentsByUser(userId);
            // isSchoolStudent false: this is the else of `orgMember?.role === 'student'`.
            if (isFreeTierCapReached(false, !!account?.isPremium, completedCount)) {
              return res.status(403).json({
                message: `Free accounts can complete up to ${FREE_ASSESSMENT_CAP} assessments.`,
                code: "FREE_ASSESSMENT_CAP_REACHED",
                cap: FREE_ASSESSMENT_CAP,
                completed: completedCount,
              });
            }
          }
        }
      }

      // A TYPED AGE must be 13-18 (owner, 2026-11-16). An age the school or
      // the child profile supplies is not the client's and is not judged.
      const ageIsFromRecord =
        !!lockedDemographicsValues &&
        Object.prototype.hasOwnProperty.call(lockedDemographicsValues, "age");
      const typedAge = (validatedData as { age?: unknown }).age;
      if (!ageIsFromRecord && typedAge !== null && typedAge !== undefined && !isAllowedStudentAge(typedAge)) {
        return res.status(400).json({ message: AGE_OUT_OF_RANGE_MESSAGE, code: "AGE_OUT_OF_RANGE" });
      }

      const assessment = await storage.createAssessment({
        ...validatedData,
        // After validatedData, so the school's or child profile's values win
        // over the client's. The cast is because the resolver is
        // field-agnostic and returns unknown; the keys are
        // SCHOOL_OWNED_ASSESSMENT_FIELDS, all of them columns here.
        ...(lockedDemographicsValues as Partial<InsertAssessment>),
        userId,
        isGuest,
        guestSessionId: guestToken,
        assessmentType,
        riasecScores,
      });

      // The repeat the school allowed has now been started: one permission is
      // one attempt. After the insert, so a create that fails spends nothing.
      if (repeatPermissionToSpend) {
        await storage.setMemberRepeatAllowed(repeatPermissionToSpend, false);
      }

      // Set guest token in httpOnly cookie for security (prevents XSS token theft)
      if (isGuest && guestToken) {
        res.cookie("guest_token", guestToken, {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "strict",
          path: "/",
          // server/services/guestAssessmentExpiry.ts derives its unfinished-
          // draft sweep window from this constant — change it there too.
          maxAge: GUEST_COOKIE_MAX_AGE_MS,
        });
      }

      // Return assessment without exposing guest token in response body
      res.json(assessment);

      // Fire-and-forget, AFTER the response so no caller pays latency for
      // it. Never awaited and never rejects (every branch inside is its own
      // try/catch — see the function) — this is deliberately the one
      // guest-facing touchpoint chosen to carry Option C's sweep (docs/
      // guest-ttl-option-c-recon.md §3): every guest assessment creation
      // hits it, so cleanup frequency tracks actual guest traffic instead
      // of deploy cadence (a boot-time sweep) or infrastructure this repo
      // does not have (an external cron).
      void sweepExpiredGuestAssessmentsIfDue();
    } catch (error) {
      if (error instanceof z.ZodError) {
        return res.status(400).json({ message: "Invalid data", errors: error.issues });
      }
      console.error("Error creating assessment:", error);
      res.status(500).json({ message: "Failed to create assessment" });
    }
  });

  app.get("/api/assessments/my", async (req: any, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const userId = req.user.userId;
      const assessments = await storage.getAssessmentsByUser(userId);
      res.json(assessments);
    } catch (error) {
      console.error("Error fetching assessments:", error);
      res.status(500).json({ message: "Failed to fetch assessments" });
    }
  });

  // Get a single assessment by ID (supports guest token auth)
  /**
   * OPEN A STUDENT'S LATEST REPORT, for staff. One route for both roles: the
   * decision is staffMayReadAssessment's, so a school admin reaches only its
   * own students and a superadmin any student. Redirects to the ordinary
   * results page, which then reads through the same rule.
   *
   * 404 for "no report" AND for "not yours", identically: a school admin must
   * not be able to learn which user ids belong to another school's students.
   */
  app.get("/api/staff/students/:userId/report", async (req: any, res) => {
    try {
      const notFound = () => res.status(404).json({ message: "No report found for this student", code: "NO_REPORT" });
      if (typeof req.isAuthenticated !== "function" || !req.isAuthenticated()) {
        return res.status(401).json({ message: "Unauthorized" });
      }
      const all = await storage.getAssessmentsByUser(req.params.userId);
      const completed = all
        .filter((a) => a.isCompleted)
        .sort((a, b) =>
          new Date(b.completedAt ?? b.createdAt ?? 0).getTime() - new Date(a.completedAt ?? a.createdAt ?? 0).getTime());
      if (!completed.length) return notFound();
      if (!(await staffMayReadAssessment(req, completed[0]))) return notFound();
      return res.redirect(`/results?assessmentId=${completed[0].id}`);
    } catch (error) {
      console.error("Error opening student report:", error);
      res.status(500).json({ message: "Failed to open report" });
    }
  });

  app.get("/api/assessments/:id", async (req: any, res) => {
    try {
      const assessment = await storage.getAssessmentById(req.params.id);
      if (!assessment) {
        // Anti-enumeration: return the same 403 as the not-owned case below so a
        // missing ID is indistinguishable from one the caller doesn't own.
        return res.status(403).json({ message: "Unauthorized to access this assessment" });
      }

      // Server-side PDF render: a print token scoped to THIS assessment
      // authorizes the read (the headless browser carries no session cookie or
      // guest token). Scoped to req.params.id exactly — a token minted for
      // assessment A can never read B (see printTokenAuthorizes). This route
      // supplies the basic-info fields the report needs, so it must accept it.
      //
      // recoveryToken is a SEPARATE, distinctly-named query param — the guest
      // report-recovery email link (mintGuestRecoveryToken) — checked through
      // the same printTokenAuthorizes verifier but never folded into
      // `printToken` itself; see that function's doc comment for why.
      const isTokenAuthorized =
        printTokenAuthorizes(req.query.printToken, req.params.id) ||
        printTokenAuthorizes(req.query.recoveryToken, req.params.id);

      // Ownership check: authenticated user must own it, or guest token must match
      if (assessment.userId) {
        if (!isTokenAuthorized && (!req.isAuthenticated() || req.user.userId !== assessment.userId)) {
          // Not the owner. A superadmin, or an admin of THIS student's school,
          // may still read it: see utils/staffReportAccess.ts. Recorded here,
          // once, because this is the one request every report view makes.
          const staff = await staffMayReadAssessment(req, assessment);
          if (!staff) {
            return res.status(403).json({ message: "Unauthorized to access this assessment" });
          }
          recordStaffReportView(req, staff, assessment);
        }
      } else {
        // Guest assessment: verify via cookie or query param
        const guestToken = req.cookies?.guest_token || req.query.guestToken;
        if (!isTokenAuthorized && (!guestToken || guestToken !== assessment.guestSessionId)) {
          return res.status(403).json({ message: "Unauthorized to access this assessment" });
        }
      }

      res.json(assessment);
    } catch (error) {
      console.error("Error fetching assessment:", error);
      res.status(500).json({ message: "Failed to fetch assessment" });
    }
  });

  /**
   * Email a guest a link back to their own report — see printToken.ts's
   * mintGuestRecoveryToken and shared/guestAssessmentExpiry.ts. Exists to
   * close the single-device gap in the guest flow (docs/
   * free-tier-retirement-recon.md §5): a completed report is otherwise
   * readable only from the browser that made it, for up to 72 hours, with
   * no recovery if that device is lost, cleared or shared before the
   * student registers.
   *
   * GUEST-ONLY, cookie-verified — identical ownership check to
   * GET /api/assessments/:id's guest branch above. An authenticated user's
   * report already has a durable account behind it and reaches this
   * endpoint's 403 the same way an unowned id does (anti-enumeration,
   * matching this file's existing shape).
   *
   * NOTHING IS PERSISTED. The email address is used once, to send, and then
   * discarded — there is no email column on assessments and this route adds
   * none. That is also why a send failure has no retry path but "type the
   * address again": there is nothing stored to retry from, by design.
   *
   * ANTI-ENUMERATION DEVIATION FROM password-reset.routes.ts:135 — READ
   * BEFORE "FIXING" THIS. That route always responds { success: true }
   * regardless of whether the account exists, because the secret it
   * protects is account existence itself. There is no equivalent secret
   * here: the caller already proved ownership of this exact assessment via
   * the guest_token cookie check above, BEFORE ever being asked for an
   * email — unlike password reset, where the email/username IS the input
   * being checked for existence. Reconciling the two patterns by making
   * this route also always report success would silently swallow every
   * Resend rejection, typo, and outage behind a green "sent" state for a
   * population (13-18 year olds on shared devices) that has no other way to
   * notice the link never arrives and no account to fall back to. That
   * silent failure is the exact thing this endpoint exists to prevent.
   */
  app.post("/api/assessments/:id/send-recovery-email", recoveryEmailLimiter, async (req: any, res) => {
    try {
      const assessment = await storage.getAssessmentById(req.params.id);
      if (!assessment) {
        return res.status(403).json({ message: "Unauthorized to access this assessment" });
      }

      // Same shape as the "not found" branch above — an authenticated
      // user's assessment and an id that doesn't exist must be
      // indistinguishable to the caller.
      if (assessment.userId) {
        return res.status(403).json({ message: "Unauthorized to access this assessment" });
      }

      const guestToken = req.cookies?.guest_token;
      if (!guestToken || guestToken !== assessment.guestSessionId) {
        return res.status(403).json({ message: "Unauthorized to access this assessment" });
      }

      if (!assessment.completedAt) {
        return res.status(400).json({
          message: "This assessment isn't finished yet, so there's no report to send.",
          code: "ASSESSMENT_NOT_COMPLETED",
        });
      }

      const bodySchema = z.object({
        email: z.string().email(),
        language: z.enum(["en", "ar"]).optional(),
      });
      const parsed = bodySchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ message: "A valid email address is required." });
      }

      // Anchored on the SAME function the server's own sweep uses, not a
      // flat duration — the link can never claim to work past the moment
      // the row it points to is deleted. If the sweep hasn't run yet but the
      // deadline has already passed, refuse rather than mint a token that
      // is dead on arrival with no signal to whoever sent it.
      const expiresAt = guestAssessmentExpiresAt(assessment.completedAt);
      if (expiresAt.getTime() <= Date.now()) {
        return res.status(410).json({
          message: "This report's recovery window has expired.",
          code: "RECOVERY_WINDOW_EXPIRED",
        });
      }

      const recoveryToken = mintGuestRecoveryToken(assessment.id, expiresAt);
      const baseUrl = process.env.APP_URL || "https://futurepath.ae";
      const resultsUrl = `${baseUrl}/results?assessmentId=${assessment.id}&recoveryToken=${encodeURIComponent(recoveryToken)}`;

      const emailResult = await sendGuestReportRecoveryEmail(
        parsed.data.email,
        resultsUrl,
        expiresAt,
        parsed.data.language ?? "en",
      );

      if (!emailResult.success) {
        // Surfaced to the caller — see this route's doc comment for why that
        // is correct here and would not be correct on password-reset.
        console.error(
          `[Recovery Email] Failed to send for assessment ${assessment.id}:`,
          emailResult.error,
        );
        return res.status(502).json({
          message: "We couldn't send that email. Check the address and try again.",
          code: "SEND_FAILED",
        });
      }

      res.json({ success: true, message: "Sent. Check your inbox for the link." });
    } catch (error) {
      console.error("Error sending guest report recovery email:", error);
      res.status(500).json({ message: "Failed to send recovery email" });
    }
  });

  /**
   * The signed-in student's licence balance.
   *
   * Exists because the client used to derive this from a CONSTANT -- a school
   * student was shown "1 allocation" because the cap was hardcoded at one, and
   * a paying account was shown unlimited because its cap was Infinity. Neither
   * is a fact about that account any more: the balance lives in a pool, and
   * only the server can say what is in it.
   *
   * `sameGradeAlreadyCharged` drives the warning before a repeat. It is a
   * warning and not a refusal -- repeating a year happens, and the product's
   * job is to say that it will cost another licence, not to decide the student
   * may not do it.
   *
   * Returns onPool: false for free accounts and guests, who are bounded by the
   * free-tier cap instead and have no balance to show.
   */
  app.get("/api/licenses/me", isAuthenticated, async (req: any, res) => {
    try {
      const userId = req.user.userId;
      const capacity = await storage.getLicenseCapacityForStudent(userId);
      if (!capacity) {
        return res.json({ onPool: false });
      }

      // The grade the NEXT assessment would be sat at: the school's record for
      // a school student, the child profile's for a parent-paid one. Read from
      // the owning row rather than from any assessment, for the same reason the
      // create path resolves school-owned fields there.
      let currentGrade: string | null = null;
      let repeatAllowed = true; // a parent's own pool: their balance, their call
      // An individual buyer with no child profile types the grade on step 1 of
      // the form, so there is no "current grade" to judge in advance; the form
      // is given every grade already charged and asks there (owner,
      // 2026-11-19). Null for everyone else, whose grade is on a record.
      let chargedGrades: string[] | null = null;
      // A school student's own licence (migration 050): null for anyone else.
      let licenceAllocated: boolean | null = null;
      if (capacity.poolOwnerType === 'organization') {
        const member = await storage.getOrganizationMemberByUserId(userId);
        currentGrade = member?.grade ?? null;
        repeatAllowed = member?.repeatAllowed === true;
        licenceAllocated = capacity.isUnlimited || !!member?.licenceAllocatedAt;
      } else {
        const child = await storage.getChildProfileByGuardianUserId(userId);
        currentGrade = child?.grade ?? null;
        if (!child) chargedGrades = await storage.getChargedCanonicalGrades(userId);
      }

      const sameGradeAlreadyCharged = await storage.hasConsumedLicenseForGrade(userId, currentGrade);
      res.json({
        onPool: true,
        poolOwnerType: capacity.poolOwnerType,
        // A school student's own availability is THEIR allocation (migration
        // 050), not the school's stock: 1 held, 0 not. Everyone else: their pool.
        available: capacity.isUnlimited
          ? null
          : licenceAllocated !== null ? (licenceAllocated ? 1 : 0) : capacity.totalAvailable,
        availableRewardCredits: capacity.availableRewardCredits,
        availablePaidLicenses: capacity.isUnlimited ? null : capacity.availablePaidLicenses,
        isUnlimited: capacity.isUnlimited,
        currentGrade,
        sameGradeAlreadyCharged,
        chargedGrades,
        licenceAllocated,
        // A school student with a report for this grade and no permission to
        // repeat it. The create route is the control; this lets the page say
        // so before the student answers anything.
        repeatBlocked: sameGradeAlreadyCharged && !repeatAllowed,
      });
    } catch (error) {
      console.error("Error reading licence balance:", error);
      res.status(500).json({ message: "Failed to read licence balance" });
    }
  });

  // Alias endpoint for backward compatibility
  app.get("/api/assessments", async (req: any, res) => {
    try {
      if (!req.isAuthenticated()) {
        return res.status(401).json({ message: "Unauthorized" });
      }

      const userId = req.user.userId;
      const assessments = await storage.getAssessmentsByUser(userId);
      res.json(assessments);
    } catch (error) {
      console.error("Error fetching assessments:", error);
      res.status(500).json({ message: "Failed to fetch assessments" });
    }
  });

  app.patch("/api/assessments/:id", async (req: any, res) => {
    try {
      // Validation: Ensure request body is an object
      if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
        return res.status(400).json({ message: "Request body must be an object" });
      }

      // Ownership verification — fetch assessment first, then check caller has rights
      const existingAssessment = await storage.getAssessmentById(req.params.id);
      if (!existingAssessment) {
        return res.status(404).json({ message: "Assessment not found" });
      }
      if (existingAssessment.userId) {
        // Authenticated user assessment — caller must be that user
        if (!req.isAuthenticated || !req.isAuthenticated() || req.user?.userId !== existingAssessment.userId) {
          return res.status(403).json({ message: "Forbidden" });
        }
      } else if (existingAssessment.guestSessionId) {
        // Guest assessment — verify via guest_token cookie
        const guestToken = req.cookies?.guest_token;
        if (!guestToken || guestToken !== existingAssessment.guestSessionId) {
          return res.status(403).json({ message: "Forbidden" });
        }
      } else {
        // Neither owner column set. The chain was `if / else if` with no else, so
        // such a row reached the update having had NO ownership check at all and
        // was writable by any unauthenticated caller. GET on this same resource
        // already fails closed on the identical shape (:212-218 uses a plain
        // else, and a NULL guestSessionId can never match a presented token), so
        // this closes an asymmetry rather than inventing a rule.
        //
        // Defensive: prod and staging both return zero rows with both columns
        // NULL. It is unreachable through any create path — POST always sets one
        // or the other (:80-82) — but it is one line and the alternative is an
        // unauthenticated write.
        return res.status(403).json({ message: "Forbidden" });
      }

      // Sanitize user input to prevent XSS
      const sanitizedBody = sanitizeRequestBody(req.body);
      
      // Define allowed fields for assessment updates.
      // SECURITY (M1): server-derived fields are intentionally NOT client-writable.
      // assessmentType (the free/premium flag), quizScore, isCompleted, riasecScores
      // and cvqScores are computed server-side — letting the client PATCH them allowed
      // a free user to self-upgrade to premium (assessmentType: 'premium') and to forge
      // scores/completion. assessmentType and riasecScores are still derived below from
      // the client-supplied *Responses, so the legitimate premium upgrade path is intact.
      //
      // 'curriculum' IS client-writable, and has to be: the student picks it in
      // CountryStep alongside the country, and the quiz filters its question
      // pool on {countryId, grade, curriculum}. It was missing from this list,
      // so every PATCH silently dropped it (POST already accepted it) and the
      // column stayed NULL for any assessment saved through the update path —
      // which is all of them after the first save. The org-student override
      // below mirrors POST so a school's curriculum still wins.
      const allowedFields = [
        'name', 'age', 'grade', 'gender', 'countryId', 'curriculum', 'favoriteSubjects',
        'prioritySubjects', 'interests', 'personalityTraits', 'careerAspirations',
        'strengths', 'workPreferences', 'riasecResponses', 'cvqResponses',
        'subjectCompetencies',
        'currentStep', 'completedAt',
        // NOT a column on assessments, and unlike educationLevel below there is
        // no shim that consumes it: nothing in client/src, server or shared
        // reads or writes currentStepMetadata. It reached updateAssessment and
        // was silently discarded by drizzle, whose buildUpdateSet iterates the
        // TABLE's columns and emits only those present in the set object. Dead,
        // inert, removed.
        //
        // educationLevel IS load-bearing and stays. It is not a column either,
        // but normalizeAssessmentPayload (:19-52) promotes it to `grade` and
        // deletes it — and this filter runs BEFORE that normalization, so
        // dropping it from the allowlist would strip the field before the shim
        // could see it, silently breaking any client still sending the legacy
        // name.
        'educationLevel'
      ];
      
      // Mass-assignment defense (M1): silently drop any field not on the allowlist
      // (e.g. the server-derived assessmentType/scores) and process only the allowed
      // ones, instead of rejecting the whole request. This keeps legit clients that
      // still send a now-disallowed field working, while preventing premium/score
      // escalation via unexpected fields.
      const filteredBody: Record<string, any> = {};
      for (const field of allowedFields) {
        if (sanitizedBody[field] !== undefined) {
          filteredBody[field] = sanitizedBody[field];
        }
      }

      /**
       * A GUEST'S NAME, AGE AND GENDER ARE NEVER STORED, and this is the line
       * that enforces it — not the form.
       *
       * The demographics step no longer shows those three inputs to a guest,
       * but that is UX: a crafted PATCH would still write whatever it liked,
       * and the whole point of the change is that a minor's identity is not
       * sitting in the database with nobody's consent behind it.
       *
       * Guest-ness comes from the ROW (`existingAssessment.userId`), already
       * checked by the ownership gate above, never from the request. Reading
       * it from the caller would let anyone claim to be a guest — harmless
       * here, since the result is storing LESS — but it would also let an
       * authenticated student's details be wiped by a forged flag.
       *
       * withholdGuestIdentity writes nulls rather than dropping the keys, so
       * a value set before this change is actively cleared on the next write
       * instead of surviving because the field was merely omitted.
       */
      const guestOwned = !existingAssessment.userId;
      const identityFiltered = withholdGuestIdentity(filteredBody, guestOwned);
      for (const key of Object.keys(identityFiltered)) {
        filteredBody[key] = identityFiltered[key];
      }

      // Same prompt-field bounds/whitelist as POST. PATCH runs no zod, so this
      // is the only guard here. Partial-update safe: fields absent from the
      // payload are skipped, so a PATCH that doesn't touch subjects/aspirations
      // is never rejected for them.
      const promptFieldError = await validatePromptInputFields(filteredBody);
      if (promptFieldError) {
        return res.status(400).json({ message: promptFieldError });
      }

      // Normalize payload before processing
      const normalizationResult = normalizeAssessmentPayload(filteredBody);
      if (normalizationResult.error) {
        return res.status(400).json({ message: normalizationResult.error });
      }
      const updateData = { ...normalizationResult.normalized };

      // Calculate RIASEC scores if responses provided, but only for an
      // entitled caller — same fix and same reasoning as POST above (see
      // isEntitledForPremiumAssessment). Runs independently of the
      // touchesSchoolOwned-gated lookup below: a RIASEC/CVQ-only save does
      // not touch the school-owned fields, so that lookup cannot be reused
      // here. existingAssessment.userId is null for a guest-owned row, which
      // is never entitled by construction.
      if (updateData.riasecResponses || updateData.cvqResponses) {
        const isEntitled = await isEntitledForPremiumAssessment(existingAssessment.userId);

        if (isEntitled) {
          if (updateData.riasecResponses) {
            try {
              updateData.riasecScores = calculateRiasecScores(updateData.riasecResponses);
              updateData.assessmentType = 'premium';
              console.log("RIASEC scores calculated on update:", updateData.riasecScores);
            } catch (error) {
              console.error("Error calculating RIASEC scores:", error);
            }
          }

          if (updateData.cvqResponses) {
            updateData.assessmentType = 'premium';
          }
        } else {
          // Silently dropped, consistent with the mass-assignment defense
          // above (:554-558) — but logged at error level with the userId, so
          // a premium user whose session lapsed mid-assessment is observable
          // instead of just losing their answers with no signal.
          console.error(
            `[assessment PATCH] dropped riasec/cvq responses from unentitled caller ` +
              `(userId=${existingAssessment.userId ?? 'guest'}, assessment=${req.params.id})`
          );
        }
      }

      // SCHOOL-OWNED FIELDS. A school enrols its students and records their name,
      // gender and grade on their behalf, and picks the country and curriculum the
      // whole school sits under. Those five are the school's to state, not the
      // student's to edit — the quiz bank is selected on {countryId, grade,
      // curriculum}, and the analytics rollups group on the school's copy, so a
      // student who edits them here detaches their own results from both.
      //
      // Previously only `curriculum` was overridden, so name, grade, gender and
      // countryId were freely writable by any student with the endpoint. The
      // field list and the resolution rule live at SCHOOL_OWNED_ASSESSMENT_FIELDS
      // / resolveSchoolOwnedFields above, including why `age` is not among them.
      //
      // MEMBERSHIP COMES FROM THE MEMBER ROW, NOT users.accountType.
      // organizationMembers.userId is .unique() (schema.ts:151), so the row both
      // proves membership and names the school in one query. accountType is a
      // bare text column with eight write sites, only one of which
      // (storage.ts:2817) is in the same transaction as the member insert, and
      // auth.ts:353 already writes a fourth value ("public") outside its own
      // documented set. Keying on it means a student whose flag is wrong keeps a
      // member row, a school and CHECK-constrained demographics while escaping
      // this lock entirely.
      //
      // role === 'student' is the test, not merely "has a member row": this table
      // holds school admins too (schema.ts:159), and an admin taking the
      // assessment personally is not a student of their school.
      const touchesSchoolOwned = SCHOOL_OWNED_ASSESSMENT_FIELDS.some((f) => updateData[f] !== undefined);
      let ageFromRecord = false;

      if (touchesSchoolOwned && existingAssessment.userId) {
        const orgMember = await storage.getOrganizationMemberByUserId(existingAssessment.userId);

        if (orgMember?.role === 'student') {
          // The organization row is only needed for the two fields it owns, so a
          // Demographics-step save (name/age/grade/gender, no country) costs one
          // query rather than two. Combined with the touchesSchoolOwned gate
          // above, a save that touches none of the five — every step after
          // Country, which is most autosaves — costs none at all. The old gate
          // could not carry over: it tested `curriculum !== undefined`, and these
          // fields are present on most demographics saves.
          const needsOrganization =
            updateData.countryId !== undefined || updateData.curriculum !== undefined;
          const organization = needsOrganization
            ? await storage.getOrganizationById(orgMember.organizationId)
            : null;

          // THE ASSESSMENT'S OWN CREATION DATE, not today. assessments.age is a
          // SNAPSHOT of who the student was when they took it: a report
          // regenerated a year later must not show a different age from the PDF
          // a parent already has, and a student whose birthday falls mid-flow
          // must not see their age change between two autosaves.
          //
          // Re-deriving here rather than skipping `age` is what keeps the lock
          // intact — a student PATCHing their own age still has it overwritten —
          // and anchoring to createdAt is what makes that overwrite idempotent:
          // it can only ever reproduce the number POST already stored.
          //
          // createdAt is defaultNow() and so is set for every row, but it is
          // nullable in the type; falling back to today is the same answer for
          // the row being created in this request's own lifetime, which is the
          // only way it could be absent.
          const { overrides, missing } = resolveSchoolOwnedFields(
            updateData,
            orgMember,
            organization,
            toDateOnlyString(existingAssessment.createdAt ?? new Date()),
          );

          // FAIL CLOSED. The old block returned the student's own value whenever
          // a lookup came up short — the student's input silently won precisely
          // when the school's was unavailable. Five of these six are supposed to
          // be guaranteed: name/gender/grade by the CHECK (schema.ts:188-191),
          // countryId/curriculum by the enrolment guard (549cd43), which refuses
          // to enrol into a school missing either.
          //
          // `age` is the exception and is NOT guaranteed: date_of_birth is
          // nullable and the role-scoped CHECK cannot land until the existing
          // student rows are filled in (migration 015). A student whose school
          // has no DOB is blocked from STARTING an assessment — at the entry
          // point, not here — so reaching this branch for age means the DOB was
          // removed after the row was created.
          // Reaching this branch therefore means an invariant has already broken,
          // so it is logged as a server error even though the response is a 4xx.
          //
          // Known population at risk: a student enrolled BEFORE 549cd43 into a
          // school with no country or curriculum. That guard is runtime, not a
          // backfill, so nothing proves the set is empty — see
          // docs/v2-phase4-step3-recon.md §2. Such a student is blocked here
          // rather than quietly writing their own value.
          if (missing.length > 0) {
            console.error(
              `[assessment PATCH] school-owned field(s) unavailable for member ${orgMember.id} ` +
                `(org ${orgMember.organizationId}): ${missing.join(', ')}`,
            );
            return res.status(400).json({
              message:
                `School setup incomplete: your school has no ${describeMissingFields(missing)} on record, ` +
                `so ${missing.length > 1 ? 'those fields cannot' : 'that field cannot'} be saved. ` +
                `Ask your school administrator to complete the school's setup.`,
            });
          }

          // Silently overwrite rather than reject. The next commit disables these
          // fields in the Demographics and Country steps, so a mismatch here means
          // a stale form or a direct API call — neither of which gives the student
          // anything to act on, and a 400 would strand a mid-assessment autosave.
          Object.assign(updateData, overrides);
          if (Object.prototype.hasOwnProperty.call(overrides, "age")) ageFromRecord = true;
        } else {
          const childProfile = await storage.getChildProfileByGuardianUserId(existingAssessment.userId);

          // THE TIMESTAMP GATE. A row created before this account ever had a
          // child profile is the account holder's OWN historical assessment —
          // taken as themselves, before the decision this schema implements
          // existed for their account — and must not be silently relabelled as
          // the child's on this PATCH. See assessmentIsChildOwned: anchored on
          // child_profiles.createdAt, inclusive, because a genuinely
          // post-registration row cannot tie with it in practice and the
          // create-time and update-time rule need to be the same predicate.
          //
          // WITHOUT THIS, a free user's pre-existing assessment would start
          // being overwritten with a LATER-registered child's identity the
          // moment they next autosaved it — fabricating history, not just
          // conflating two subjects' Career Journeys (docs/
          // parent-registers-scoping.md item 1's residual conflation, which
          // this closes at the write side; Profile.tsx's read side is the
          // next, separate commit).
          if (childProfile && assessmentIsChildOwned(existingAssessment.createdAt, childProfile.createdAt)) {
            const { overrides, missing } = resolveChildOwnedFields(
              updateData,
              childProfile,
              // THE ASSESSMENT'S OWN CREATION DATE, matching the school branch
              // above, for the same reason: age is a snapshot of who the child
              // was when this row was created, re-derived idempotently rather
              // than drifting with today's date on every autosave.
              toDateOnlyString(existingAssessment.createdAt ?? new Date()),
            );

            if (missing.length > 0) {
              console.error(
                `[assessment PATCH] child-owned field(s) unavailable for child profile ${childProfile.id} ` +
                  `(assessment ${req.params.id}): ${missing.join(', ')}`,
              );
              return res.status(400).json({
                message: `Your account setup is incomplete: missing ${describeMissingFields(missing)}. Please contact support.`,
              });
            }

            Object.assign(updateData, overrides);
            if (Object.prototype.hasOwnProperty.call(overrides, "age")) ageFromRecord = true;
          }
        }
      }

      // A TYPED AGE must be 13-18; see the same check on POST.
      if (!ageFromRecord && updateData.age !== null && updateData.age !== undefined && !isAllowedStudentAge(updateData.age)) {
        return res.status(400).json({ message: AGE_OUT_OF_RANGE_MESSAGE, code: "AGE_OUT_OF_RANGE" });
      }

      // INVALIDATE AN UNSUBMITTED QUIZ WHEN THE SUBJECT SET ACTUALLY CHANGES.
      //
      // The quiz pool is built from favoriteSubjects, but ONLY on first
      // generation: POST /quiz/generate short-circuits on an existing quiz row
      // and re-serves the stored questions forever (quiz.routes.ts). So a
      // student who goes back to Subjects, picks differently and returns would
      // sit a quiz about subjects they no longer claim, and the report's Subject
      // Strengths block would be computed from it. Dropping the stale attempt
      // here lets the next generate rebuild from the new subjects.
      //
      // TRIGGERED BY THE DATA CHANGE, NOT BY THE BACK BUTTON. Putting it here
      // rather than on the client's back navigation is what makes "went back to
      // look, changed nothing" cost nothing: no diff, no delete. It also needs no
      // snapshot state to survive a reload, cannot be bypassed by reaching step 3
      // another way (resume, a direct PATCH), and keeps the rule next to the
      // write that breaks the invariant.
      //
      // SETS, NOT ARRAYS. Both sides are normalized first (normalizeSubjects runs
      // over the payload above, and the stored value was normalized by whichever
      // write produced it), then compared order-insensitively — otherwise merely
      // reordering the same subjects, or an alias resolving to the same canonical
      // name, would destroy a quiz for no reason.
      //
      // prioritySubjects IS DELIBERATELY EXCLUDED. It changes how many questions
      // each subject gets (calculateQuizDistribution), not which subjects are in
      // the pool. A stale distribution is a far smaller wrong than a stale pool,
      // and invalidating on it would wipe a quiz for a student who only
      // reordered their priorities.
      //
      // completedAt === null is the hard guard: a submitted quiz is scored, that
      // score is already on the assessment, and it stays. A student who has
      // submitted cannot reach Subjects to change them anyway — QuizStep offers
      // no Back once completed — but this does not rely on the UI for that.
      let quizDiscarded = false;
      if (Array.isArray(updateData.favoriteSubjects)) {
        const before = new Set((existingAssessment.favoriteSubjects as string[] | null) ?? []);
        const after = new Set(updateData.favoriteSubjects as string[]);
        const changed =
          before.size !== after.size || [...after].some((subject) => !before.has(subject));

        if (changed) {
          const existingQuiz = await storage.getAssessmentQuizByAssessmentId(req.params.id);
          if (existingQuiz && !existingQuiz.completedAt) {
            await storage.deleteAssessmentQuiz(existingQuiz.id);
            quizDiscarded = true;
            console.log(
              `[Quiz] Subjects changed on assessment ${req.params.id} — discarded unsubmitted quiz ${existingQuiz.id}`
            );
          }
        }
      }

      const assessment = await storage.updateAssessment(req.params.id, updateData);

      // REPORTED ONLY WHEN A ROW WAS ACTUALLY DELETED — not when subjects changed
      // and there was no quiz, and not when nothing changed. This is the only
      // moment anything knows the quiz was discarded: POST /quiz/generate cannot
      // infer it, because the evidence is the row it no longer finds, and a fresh
      // rebuild is byte-identical to a first visit (responses: [], completed:
      // false). Without this the student returns to a silently emptied quiz.
      //
      // A RESPONSE FIELD, NOT A COLUMN OR A FLAG ON THE ASSESSMENT: it is true
      // for exactly one read and then gone, which is the lifetime of the fact.
      // Persisting it would mean owning when to clear it, and every wrong answer
      // to that shows a student a notice about something that did not just happen.
      //
      // Spread first so the field cannot be shadowed by a column of the same name
      // if one is ever added.
      res.json(quizDiscarded ? { ...assessment, quizDiscarded: true } : assessment);
    } catch (error) {
      console.error("Error updating assessment:", error);
      res.status(500).json({ message: "Failed to update assessment" });
    }
  });

  /**
   * Claim a guest's assessments into the account they just created.
   *
   * READS THE COOKIE, NOT THE BODY, and that is the whole fix. This used to
   * require `guestSessionId` in the request body and 400 without it — a value
   * the client is STRUCTURALLY FORBIDDEN from holding, because the token is set
   * httpOnly (:327) and deliberately withheld from the create response (:335).
   * Both of those are correct: an httpOnly token cannot be stolen by XSS. The
   * contract was the wrong half. AuthCallback read the id from a localStorage
   * key that nothing has ever written, so the condition guarding this call was
   * never true and the claim had never once run.
   *
   * `req.cookies.guest_token` is what every other guest-authorized route already
   * reads (:385, :433, recommendations.routes.ts) — this was the only guest path
   * in the codebase looking in the body.
   *
   * STILL FAILS CLOSED. The cookie is presented, not asserted: the browser sends
   * it because it was set on this origin, and storage.migrateGuestAssessments
   * re-verifies every id against it server-side, refusing any row that already
   * has an owner. A caller cannot claim another user's assessment by guessing an
   * id, and cannot claim anything at all without holding the token that created
   * it.
   */
  app.post("/api/assessments/migrate", isAuthenticated, async (req: any, res) => {
    try {
      const { guestAssessmentIds } = req.body;
      const userId = req.user.userId;

      if (!Array.isArray(guestAssessmentIds) || guestAssessmentIds.length === 0) {
        return res.status(400).json({ message: "No assessments to migrate" });
      }

      const guestToken = req.cookies?.guest_token;
      if (!guestToken) {
        return res.status(400).json({ message: "No guest session to migrate from" });
      }

      const migratedCount = await storage.migrateGuestAssessments(guestAssessmentIds, userId, guestToken);

      // CLEAR THE COOKIE ONLY WHEN SOMETHING WAS ACTUALLY CLAIMED.
      //
      // A claimed row now has a userId, so the guest branch of the ownership gate
      // (recommendations.routes.ts) no longer applies to it — but the cookie
      // would still be presented on every subsequent request, and leaving a live
      // token for a row that has an owner is a credential outliving its purpose.
      //
      // PARTIAL SUCCESS IS THE NORMAL CASE, NOT AN EDGE CASE, so this is
      // deliberately `> 0` and not `=== guestAssessmentIds.length`. A fresh token
      // is minted per guest assessment (:186 — the create path never reuses an
      // existing cookie) and res.cookie overwrites the previous one, so one token
      // matches exactly one row while localStorage accumulates the ids of every
      // guest assessment this browser has ever seen. A guest who did two
      // assessments sends two ids and can only ever claim the newer: the older
      // one's token was overwritten in the browser and is unrecoverable. Requiring
      // a full match would therefore leave the cookie live forever for anyone with
      // more than one, which is the opposite of what this clear is for.
      //
      // Nothing is lost by clearing on a partial claim. The ids that did not
      // migrate were never claimable with THIS token — they carry different ones —
      // so the cookie was not their access path either.
      //
      // Zero claimed means the cookie matched nothing. It is left alone on
      // purpose: it may still be the only thing authorizing a report the user can
      // currently read, and destroying that access while granting no ownership in
      // exchange would take a report away rather than save one.
      //
      // Flags must mirror the ones at :326-333 or the browser keeps the cookie.
      if (migratedCount > 0) {
        res.clearCookie("guest_token", {
          httpOnly: true,
          secure: process.env.NODE_ENV === "production",
          sameSite: "strict",
          path: "/",
        });
      }

      res.json({ 
        success: true, 
        migratedCount,
        message: `Successfully migrated ${migratedCount} assessment(s) to your account` 
      });
    } catch (error) {
      console.error("Error migrating assessments:", error);
      res.status(500).json({ message: "Failed to migrate assessments" });
    }
  });
}
