import type { Express } from "express";
import { storage, LicenceNotAllocatedError } from "../storage";
import { staffMayReadAssessment } from "../utils/staffReportAccess";
import { generateRecommendations } from "../services/matching";
import { syncWEFSkillsProfile } from "../services/wefOrchestrator";
import {
  recommendationsLimiter,
  printableRecommendationsLimiter,
  pdfLimiter,
} from "../middleware/rateLimiter.middleware";
import { db } from "../db";
import { recommendations, assessments, organizationMembers } from "@shared/schema";
import { eq } from "drizzle-orm";
import {
  generateEnhancedReasoning,
  generateWorkStyleFit,
  generateStrengthsGrowth,
  generateEnhancedActionSteps,
} from "../services/premiumNarratives";
import { isPremiumAssessment } from "../utils/assessmentTier";
import { FREE_ASSESSMENT_CAP, isFreeTierCapReached } from "@shared/assessmentLimits";
import { formatFreeReasoning, buildFreeActionSteps } from "../services/freeNarrative";
import { collectMissingComponents } from "../utils/assessmentCompleteness";
import {
  mintPrintToken,
  printTokenAuthorizes,
  PDF_GOTO_TIMEOUT_MS,
  PDF_WAIT_FOR_READY_TIMEOUT_MS,
} from "../utils/printToken";
import { toClientRecommendations, toClientCareerMatch } from "../utils/recommendationView";
import type { Career } from "@shared/schema";
import { isNarrativeDegradedMessage } from "@shared/pdfNarrativeDegradation";

/** Escape regex metacharacters so user-supplied strings are treated as literals. */
const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * When the client requests lang=ar, merge Arabic fields over English equivalents
 * so both the raw AR fields AND the primary fields carry localised content.
 */
function localizeCareer(career: Career | undefined, isArabic: boolean): Career | undefined {
  if (!career || !isArabic) return career;
  return {
    ...career,
    title: career.titleAr || career.title,
    description: career.descriptionAr || career.description,
    requiredSkills: (career.requiredSkillsAr && career.requiredSkillsAr.length > 0)
      ? career.requiredSkillsAr
      : career.requiredSkills,
    educationLevel: career.educationLevelAr || career.educationLevel,
  };
}

export function registerRecommendationsRoutes(app: Express) {
  // Generate recommendations using dynamic matching service
  app.post("/api/recommendations/generate/:assessmentId", recommendationsLimiter, async (req, res) => {
    try {
      const assessment = await storage.getAssessmentById(req.params.assessmentId);
      if (!assessment) {
        // Anti-enumeration: same 403 as the not-owned case below so a missing
        // assessment is indistinguishable from one the caller doesn't own.
        return res.status(403).json({ message: "Forbidden" });
      }

      // IDOR protection (C4): fail closed. The previous guard returned 403 only
      // when req.isAuthenticated() was true, so an UNAUTHENTICATED caller sailed
      // straight through and could trigger paid LLM recommendation generation on
      // any student's assessment just by guessing/replaying its ID — an
      // unauthenticated data-exposure + cost-abuse hole.
      //
      // Require positive proof of ownership: a registered-user assessment may be
      // accessed only by that authenticated user; a guest assessment only by the
      // caller presenting the matching guest token. Anyone else — unauthenticated,
      // authenticated non-owner, or guest without the token — is denied. Mirrors
      // the C2 ownership gate on GET /api/recommendations.
      const guestToken = (req.query.guestToken as string | undefined) || (req as any).cookies?.guest_token;
      let owns = false;
      if (assessment.userId) {
        owns = req.isAuthenticated() && (req.user as any)?.userId === assessment.userId;
      } else {
        owns = !!guestToken && guestToken === assessment.guestSessionId;
      }
      if (!owns) {
        return res.status(403).json({ message: "Forbidden" });
      }

      // FREE-TIER CAP, AUTHORITATIVE. The POST guard in assessment.routes.ts
      // bounds how many assessments can be STARTED; this is where one is
      // COMPLETED (the isCompleted flip in the transaction below), so this is
      // the check that keeps the count exact. Two tabs opened at cap-1 both pass
      // the create guard; only one of them gets past here.
      //
      // Counts assessments OTHER than this one, which is what makes a re-run
      // safe: regenerating an already-completed assessment is not a new
      // completion, and excluding it means the same call is allowed on the
      // second pass as on the first. Without that, every re-run of the cap-th
      // assessment would 403.
      //
      // Guests (no userId) are not bound by this cap, and neither are POOLED
      // takers — school students and self-payers alike. Their bound is their
      // licence pool, which is checked advisorily at create time and spent
      // authoritatively by storage.consumeLicense in the transaction below.
      //
      // This comment used to say the school allocation was "enforced at create
      // time against the member row" and that a self-payer's limit was
      // users.purchased_licenses. The first is no longer how it works, and the
      // second was never true in code — nothing counted against that column
      // until the ledger existed. Both populations now run through one pool.
      if (assessment.userId) {
        const account = await storage.getUser(assessment.userId);
        const orgMember = await storage.getOrganizationMemberByUserId(assessment.userId);
        const isSchoolStudent = orgMember?.role === 'student';
        const isPremiumUser = !!account?.isPremium;

        // No payment gate (owner, 2026-11-13): an unpaid account with a child
        // profile is a free account, bounded by the cap below. It was refused
        // 402 PAYMENT_REQUIRED here from 2026-09-16 until then.
        if (!isSchoolStudent && !isPremiumUser) {
          const otherCompleted = await storage.countCompletedAssessmentsByUser(
            assessment.userId,
            req.params.assessmentId,
          );
          if (isFreeTierCapReached(isSchoolStudent, isPremiumUser, otherCompleted)) {
            return res.status(403).json({
              message: `Free accounts can complete up to ${FREE_ASSESSMENT_CAP} assessments.`,
              code: "FREE_ASSESSMENT_CAP_REACHED",
              cap: FREE_ASSESSMENT_CAP,
              completed: otherCompleted,
            });
          }
        }
      }

      // STRICT VALIDATION: Check all required components are complete
      // Use assessmentType to determine tier (not user.isPremium, as single assessments can be premium)
      const isPremium = isPremiumAssessment(assessment.assessmentType);

      // CVQ lives in its own table, so resolve it here and let the pure gate
      // decide. Only premium requires it, so skip the query for free.
      const hasCvqResult = isPremium
        ? !!(await storage.getCvqResultByAssessmentId(req.params.assessmentId))
        : false;

      /**
       * Guest-ness comes from the ROW, never from the request. `userId` is the
       * column that decides who owns this assessment and it was already
       * checked by the ownership gate above; a guest is simply a row with
       * none. Reading it from the caller would let anyone claim to be a guest
       * and skip the name/age requirement on a school student's report.
       */
      const isGuest = !assessment.userId;

      const missingComponents = collectMissingComponents(assessment, { isPremium, hasCvqResult, isGuest });

      if (missingComponents.length > 0) {
        return res.status(400).json({ 
          message: `Assessment incomplete. Missing: ${missingComponents.join(", ")}`,
          missingComponents,
          isPremium
        });
      }

      /**
       * NO LICENCE ALLOCATED, NO REPORT (owner, 2026-12-08). Asked here,
       * before any scoring, so the student is told at once; consumeLicense
       * asks again inside the transaction, which is the control. A report
       * already charged regenerates freely. Nothing is written: the answers
       * stay, and the report can be generated once the school allocates.
       */
      if (assessment.userId) {
        const member = await storage.getOrganizationMemberByUserId(assessment.userId);
        if (member?.role === 'student' && !member.licenceAllocatedAt) {
          const org = await storage.getOrganizationById(member.organizationId);
          const charged = await storage.isAssessmentCharged(req.params.assessmentId);
          if (!org?.isUnlimitedLicenses && !charged) {
            return res.status(403).json({
              message: "No licence is allocated to you. Your answers are saved. Contact your school admin to allocate a licence, then come back for your report.",
              code: "NO_LICENCE_ALLOCATED",
            });
          }
        }
      }

      // Sync WEF Skills Profile for premium assessments (non-blocking)
      if (isPremium) {
        try {
          await syncWEFSkillsProfile(storage, assessment);
        } catch (error) {
          console.error("[WEF] Non-blocking sync error:", error);
        }
      }

      // Generate recommendations using dynamic matching service
      const careerMatches = await generateRecommendations(storage, req.params.assessmentId);

      // Invalidate any cached LLM narratives for this assessment so a fresh
      // run always generates new narratives with the latest data.
      try {
        await storage.invalidateLlmNarrativeCacheForAssessment(req.params.assessmentId);
      } catch (cacheErr) {
        console.warn("[LLM Cache] Failed to invalidate on re-run:", cacheErr);
      }

      // Use transaction to ensure atomic delete→create→update operations
      await db.transaction(async (tx) => {
        // Delete existing recommendations
        await tx.delete(recommendations).where(eq(recommendations.assessmentId, req.params.assessmentId));

        // Map CareerMatch format to database schema and save
        for (const match of careerMatches) {
          // Extract component scores to map to legacy schema fields
          const componentMap = new Map(match.componentScores.map(c => [c.key, c.score]));
          
          // ALWAYS store component-based reasoning for audit trail
          const componentReasoning = match.componentScores
            .map(c => `${c.displayName} (${c.weight}%): ${c.score.toFixed(1)}% - ${c.reasoning}`)
            .join(' | ');
          
          // Basic action steps (enhanced narratives generated on-demand at GET time)
          const basicActionSteps = [
            `Complete ${match.career.educationLevel}`,
            `Build skills in: ${match.career.requiredSkills.slice(0, 3).join(', ')}`
          ];
          
          await tx.insert(recommendations).values({
            assessmentId: req.params.assessmentId,
            careerId: match.career.id,
            overallMatchScore: match.overallScore,
            // Map available legacy fields (subjects, interests, vision)
            subjectMatchScore: componentMap.get('subjects') || 0,
            interestMatchScore: componentMap.get('interests') || 0,
            countryVisionAlignment: componentMap.get('vision') || 0,
            futureMarketDemand: 0, // Deprecated, always 0
            // Structured per-career breakdown: faithfully stores ALL components the
            // scorer produced for this tier (subjects/interests/vision/riasec/cvq/wef_skills),
            // so the render can show the true tier-aware component set. reasoning omitted
            // (already lives in the reasoning text blob below).
            componentBreakdown: match.componentScores.map(c => ({
              key: c.key,
              displayName: c.displayName,
              score: c.score,
              weight: c.weight,
            })),
            // WHICH SCORING REGIME PRODUCED THIS ROW. Written here rather than in
            // matching.ts so the scorer stays the producer and the route the
            // persister, matching componentBreakdown above. Existing rows keep
            // NULL and are never backfilled — see shared/schema.ts.
            scoringProvenance: match.scoringProvenance,
            // Store component reasoning for audit trail (premium narratives generated dynamically)
            reasoning: componentReasoning,
            actionSteps: basicActionSteps,
            requiredEducation: match.career.educationLevel,
          });
        }

        // Mark assessment as completed
        const completedAt = new Date();
        await tx.update(assessments)
          .set({ isCompleted: true, completedAt })
          .where(eq(assessments.id, req.params.assessmentId));

        // Update organization member's completion status if user belongs to an organization
        if (assessment.userId) {
          await tx.update(organizationMembers)
            .set({ hasCompletedAssessment: true, assessmentCompletedAt: completedAt })
            .where(eq(organizationMembers.userId, assessment.userId));
        }

        /**
         * SPEND THE LICENCE. This is the moment a licence is actually used --
         * not at purchase, not at enrolment, not when the assessment was
         * started. Everything before this point is free.
         *
         * Inside the same transaction as the completion flip above, so a
         * generated report and its charge are the same atomic fact: there is
         * no window in which a school has a report it was not billed for, or a
         * billed licence with no report to show for it.
         *
         * Idempotent. Regenerating a report re-scores and rewrites the matches
         * by design, and that must not bill twice -- the ledger's unique
         * constraint on the assessment makes the second call a no-op.
         *
         * FREE-TIER AND GUEST ASSESSMENTS ARE NOT BILLED, and they are bounded
         * by DIFFERENT things -- this comment used to say both were held by
         * "the free cap", which is wrong for guests and the kind of inaccuracy
         * that gets acted on. FREE_ASSESSMENT_CAP counts lifetime completions
         * per AUTHENTICATED account; a guest has no userId, so there is nothing
         * to count against. What bounds a guest is recommendationsLimiter on
         * this route (by address) plus the tier gate on the PDF, which is the
         * sold artefact. Unlimited free on-screen reports per address is the
         * accepted cost of an unpaid tier, not an oversight.
         */
        if (assessment.userId) {
          await storage.consumeLicense(tx, {
            studentUserId: assessment.userId,
            assessmentId: req.params.assessmentId,
            grade: assessment.grade,
          });
        }
      });

      res.json({
        success: true,
        count: careerMatches.length,
        // Same strip as the GET path, on the other type: these are freshly
        // scored CareerMatch objects, not stored rows, and they carry the
        // scoring-regime identifiers TWICE — as `scoringProvenance` and as
        // `appliedConfigVersion`, which is the identical string.
        recommendations: careerMatches.map(toClientCareerMatch) // Return new format for immediate use
      });
    } catch (error) {
      if (error instanceof LicenceNotAllocatedError) {
        return res.status(403).json({
          message: "No licence is allocated to you. Your answers are saved. Contact your school admin to allocate a licence, then come back for your report.",
          code: "NO_LICENCE_ALLOCATED",
        });
      }
      console.error("Error generating recommendations:", error);
      res.status(500).json({ message: "Failed to generate recommendations" });
    }
  });

  // Get recommendations for an assessment (or guest with guestToken)
  // Accepts optional ?lang=ar (or Accept-Language: ar) to promote Arabic career fields
  app.get("/api/recommendations", async (req: any, res) => {
    try {
      let assessmentId = req.query.assessmentId as string | undefined;
      // Support both query param (legacy) and httpOnly cookie (secure)
      const guestToken = (req.query.guestToken as string | undefined) || req.cookies?.guest_token;
      // Resolve requested language: query param takes priority over Accept-Language header
      const langParam = (req.query.lang as string | undefined) || '';
      const acceptLang = (req.headers['accept-language'] || '').toLowerCase();
      const isArabic = langParam === 'ar' || (!langParam && acceptLang.startsWith('ar'));

      // If no assessmentId but guestToken provided, try to find guest assessment
      if (!assessmentId && guestToken) {
        if (guestToken.startsWith('guest_')) {
          const guestAssessment = await storage.getAssessmentByGuestToken(guestToken);
          if (guestAssessment) {
            assessmentId = guestAssessment.id;
          }
        }
      }

      if (!assessmentId) {
        return res.json([]);
      }

      // IDOR protection (C2): assessmentId is caller-supplied via query param, so we
      // must verify ownership BEFORE returning any of this assessment's data —
      // otherwise any user (or an unauthenticated client) could read another
      // student's recommendations, scores and narratives by replaying/guessing an
      // assessment ID.
      //
      // We return an empty list (NOT 403) for both the not-found and not-owned
      // cases so the two are indistinguishable. On a minors' platform, a 403-vs-[]
      // difference would let an attacker confirm which assessment IDs map to real
      // students — an enumeration oracle that is itself a leak. So we close it here
      // rather than mirroring GET /api/assessments/:id, which still returns 404/403
      // (logged as a follow-up finding to fix later).
      const assessment = await storage.getAssessmentById(assessmentId);
      let owns = false;
      if (assessment) {
        if (assessment.userId) {
          // Registered-user assessment — caller must be that authenticated user
          owns = req.isAuthenticated() && req.user?.userId === assessment.userId;
        } else {
          // Guest assessment — caller must present the matching guest token
          owns = !!guestToken && guestToken === assessment.guestSessionId;
        }
        // Server-side PDF render: a print token scoped to THIS assessment
        // authorizes the read. The headless browser carries no session cookie;
        // the token (minted only after an ownership check in the PDF route)
        // stands in as proof of ownership for this one assessmentId only.
        //
        // recoveryToken is a SEPARATE, distinctly-named query param — the
        // guest report-recovery email link (mintGuestRecoveryToken) — checked
        // through the same printTokenAuthorizes verifier but never folded
        // into `printToken` itself; see that function's doc comment for why.
        if (
          !owns &&
          (printTokenAuthorizes(req.query.printToken, assessmentId) ||
            printTokenAuthorizes(req.query.recoveryToken, assessmentId))
        ) {
          owns = true;
        }
        // Staff of this student's school, or a superadmin: read-only.
        if (!owns && (await staffMayReadAssessment(req, assessment))) {
          owns = true;
        }
      }
      if (!assessment || !owns) {
        return res.json([]);
      }

      // STRIPPED HERE, before the enrichment, not at each return. The five
      // branches below all answer with `{ ...rec, ... }`, so the operator-only
      // columns were reaching the student on every one of them — see
      // server/utils/recommendationView.ts for why this is a strip rather than
      // an explicit projection, and why the array is the right place for it.
      const recommendations = toClientRecommendations(
        await storage.getRecommendationsByAssessment(assessmentId),
      );

      // Tier check / premium narratives (assessment already fetched above for the
      // ownership gate, so we reuse it rather than querying again).
      const isPremium = isPremiumAssessment(assessment?.assessmentType);

      // Fetch CVQ result for premium users (needed for enhanced narratives)
      const cvqResult = isPremium && assessmentId ? await storage.getCvqResultByAssessmentId(assessmentId) : null;

      // Resolve narrative language. THIS MUST AGREE WITH isArabic ABOVE — they
      // are the same question asked twice in one handler, and they used to answer
      // it from different sources: isArabic reads ?lang= then Accept-Language,
      // while this read ?lang= then the user's STORED preference and never looked
      // at the header at all.
      //
      // The gap was visible. A signed-in student reading the report in Arabic
      // sends Accept-Language: ar (queryClient sets it from the language toggle)
      // but may have no stored preferredLanguage, because it is only persisted
      // when the toggle is used while signed in and the PATCH that saves it is
      // fire-and-forget. isArabic was then true and this was "en": the careers,
      // skills and reasoning around the student came back Arabic while the
      // generated action steps — which read narrativeContext.language — came back
      // English, inside the same card. That is the "English sentences inside the
      // Arabic report" symptom, and it needed no missing translation to produce.
      //
      // Order: explicit ?lang= wins (the PDF renderer sets it so the download
      // language is honoured), then the live request signal, then the stored
      // default. The header is preferred over the stored value deliberately — it
      // is what the reader chose in the UI they are looking at right now, where
      // the stored value is a default that may predate that choice.
      const langOverride = typeof req.query.lang === 'string' ? req.query.lang : null;
      let narrativeLanguage: string =
        (langOverride === 'ar' || langOverride === 'en') ? langOverride : (isArabic ? 'ar' : 'en');
      if (!langOverride && !acceptLang.startsWith('ar') && !acceptLang.startsWith('en') && assessment?.userId) {
        const narrativeUser = await storage.getUser(assessment.userId);
        narrativeLanguage = narrativeUser?.preferredLanguage || "en";
      }

      // Build English→Arabic sector name map so reasoning text shows Arabic sector
      // labels when the client requests Arabic output (lang=ar / Accept-Language: ar).
      // The reasoning field is stored with English sector names; we substitute them
      // at serve-time so the PDF (and web view) shows the correct localised label.
      // countryNameEn/Ar capture the country name pair for the same substitution.
      let sectorArMap: Map<string, string> | null = null;
      let countryNameEn: string | null = null;
      let countryNameAr: string | null = null;
      if (isArabic && assessment?.countryId) {
        const country = await storage.getCountryById(assessment.countryId);
        const sectorsEn = country?.prioritySectors as string[] | undefined;
        const sectorsAr = country?.prioritySectorsAr as string[] | undefined;
        if (sectorsEn && sectorsAr && sectorsAr.length > 0) {
          sectorArMap = new Map<string, string>();
          sectorsEn.forEach((en, i) => {
            const ar = sectorsAr[i];
            if (ar) sectorArMap!.set(en, ar);
          });
        }
        if (country?.name && country?.nameAr) {
          countryNameEn = country.name;
          countryNameAr = country.nameAr;
        }
      }

      // Check LLM availability once for the whole request (avoids per-career round trips)
      let llmAvailable = false;
      let llmNarrativeModule: typeof import("../services/llmNarrativeService") | null = null;
      if (isPremium) {
        try {
          llmNarrativeModule = await import("../services/llmNarrativeService");
          llmAvailable = await llmNarrativeModule.isLlmServiceAvailable(storage);
        } catch {
          llmAvailable = false;
        }
      }

      // Bulk-fetch WEF skill tags for all careers (one query, JOIN with wef_skills for nameAr)
      const careerIds = recommendations.map(r => r.careerId);
      const allWefSkills = await storage.getWefSkillsForCareers(careerIds);
      // Group by careerId, top 5 per career sorted by affinityScore desc
      const wefSkillsByCareer = new Map<string, Array<{ name: string; nameAr: string | null; description: string; descriptionAr: string | null }>>();
      for (const row of allWefSkills) {
        const list = wefSkillsByCareer.get(row.careerId) ?? [];
        list.push({ name: row.name, nameAr: row.nameAr, description: row.description, descriptionAr: row.descriptionAr });
        wefSkillsByCareer.set(row.careerId, list);
      }
      // allWefSkills is ordered by affinityScore asc from the query; reverse to get desc, keep top 5
      Array.from(wefSkillsByCareer.keys()).forEach((cid) => {
        const list = wefSkillsByCareer.get(cid)!;
        wefSkillsByCareer.set(cid, list.reverse().slice(0, 5));
      });

      // The quiz's per-subject scores, read ONCE: the action steps name the
      // student's strongest subject, and without these they named the first
      // one ticked. A missing quiz is not an error; the steps fall back.
      let quizSubjectScores: Record<string, unknown> | null = null;
      if (isPremium && assessment) {
        try {
          const quiz = await storage.getAssessmentQuizByAssessmentId(assessment.id);
          quizSubjectScores = (quiz?.subjectScores as Record<string, unknown> | null) ?? null;
        } catch {
          quizSubjectScores = null;
        }
      }

      // Enrich with career details and generate premium narratives on-demand
      const enriched = await Promise.all(
        recommendations.map(async (rec) => {
          const career = await storage.getCareerById(rec.careerId);
          const wefSkillTags = wefSkillsByCareer.get(rec.careerId) ?? [];

          // ONE localized career for every branch below. It was called four
          // separate times on four return paths, which is how the premium branch
          // came to localize AFTER generating (fixed in 6fc35a4) while the others
          // localized on the way out.
          const localizedCareer = localizeCareer(career, isArabic);
          const stepsLanguage: "en" | "ar" = isArabic ? 'ar' : 'en';
          
          // Premium tier: Generate enhanced narratives dynamically (not stored in DB)
          if (isPremium && assessment && career) {
            // Defensive null guards before generating narratives
            const hasRiasecData = assessment.riasecScores && typeof assessment.riasecScores === 'object' &&
              typeof (assessment.riasecScores as any).R === 'number';
            const hasCvqData = cvqResult?.normalizedScores;

            // Only generate narratives if we have required data
            if (hasRiasecData) {
              try {
                // LOCALIZE BEFORE GENERATING, not after. This used to run only on
                // the way out, one line below the generators, so every heuristic
                // generator interpolated the ENGLISH career into Arabic sentence
                // templates: generateEnhancedActionSteps builds
                // `... مهارات مثل ${skills01}` from career.requiredSkills, and
                // requiredSkillsAr — which localizeCareer had been swapping in all
                // along — arrived too late to be used. The templates are already
                // fully bilingual (premiumNarratives.ts); they were being fed the
                // wrong ingredients.
                //
                // NOT passed to the LLM, deliberately. The heuristic generators
                // interpolate these values verbatim, so they need them
                // pre-localized; generateCareerReasoningNarrative instead receives
                // the language as an explicit instruction and writes its own prose,
                // so it keeps the canonical English career and is unaffected. That
                // also leaves the prompt text stable, which matters because the
                // narrative cache is keyed on (assessment, career, promptKey,
                // language) and not on prompt content — a changed prompt would not
                // invalidate anything.
                //
                // localTitle() inside the generators stays correct either way: it
                // reads career.titleAr, which localizeCareer preserves rather than
                // consumes, so running it against an already-localized career is
                // idempotent.
                const narrativeContext = {
                  assessment,
                  career: localizedCareer!,
                  riasecScores: assessment.riasecScores as any,
                  cvqScores: hasCvqData ? (cvqResult.normalizedScores as Record<string, any>) : undefined,
                  overallScore: rec.overallMatchScore,
                  language: narrativeLanguage,
                  subjectScores: quizSubjectScores,
                };

                // Generate "Why This Career?" via LLM (with {{language}} variable support)
                // when the LLM service is configured; fall back to heuristic generator otherwise.
                let premiumReasoning: string;
                if (llmAvailable && llmNarrativeModule) {
                  const llmResult = await llmNarrativeModule.generateCareerReasoningNarrative(
                    storage,
                    assessment,
                    career,
                    rec.overallMatchScore,
                    narrativeLanguage,
                    rec.componentBreakdown as any
                  );
                  premiumReasoning = llmResult.success && llmResult.narrative
                    ? llmResult.narrative
                    : generateEnhancedReasoning(narrativeContext);
                } else {
                  premiumReasoning = generateEnhancedReasoning(narrativeContext);
                }

                // Work Style Fit and Strengths/Growth use heuristic generators
                // (no LLM prompt templates exist for these sections yet)
                const workStyleFit = generateWorkStyleFit(narrativeContext);
                const strengthsGrowth = generateStrengthsGrowth(narrativeContext);
                const enhancedActionSteps = generateEnhancedActionSteps(narrativeContext);

                // Return enriched recommendation with both component reasoning and premium narratives
                return {
                  ...rec,
                  career: localizedCareer,
                  wefSkillTags,
                  // Add premium fields (not stored in DB, generated on-demand)
                  premiumReasoning,
                  workStyleFit,
                  strengthsGrowth,
                  premiumActionSteps: enhancedActionSteps,
                };
              } catch (error) {
                console.error('[Premium Narratives] Error generating for career:', career.id, error);
                // Fallback: return basic recommendation without premium narratives
                return { ...rec, career: localizedCareer, wefSkillTags };
              }
            }
          }

          // FREE tier: RENDER the narrative rather than withhold it.
          //
          // This used to return `reasoning: null, premiumReasoning: null,
          // locked: true`, and the client drew a blurred skeleton with an
          // "Unlock full report" button where the explanation belonged. The data
          // was never missing — the stored rec.reasoning blob has been written
          // for both tiers all along — it was only unreadable, because it is an
          // audit string of component names, weights and percentages. So format
          // it instead of hiding it. Deterministic, no LLM, no new data: see
          // server/services/freeNarrative.ts.
          //
          // The page-wide `locked` flag is gone, replaced by the single narrow
          // `pdfLocked`: GET /api/recommendations/pdf/:id 403s for free, and
          // that is now the only thing the response withholds. Everything the
          // free report renders, it renders in full — the difference from
          // premium is which BLOCKS appear (the client omits the three
          // career-fact blocks for a free assessmentType), not whether the
          // content behind them is legible.
          //
          // Gated on `!isPremium`, so a premium assessment that merely lacked
          // RIASEC data (and fell through the branch above) is unaffected —
          // premium behaviour is unchanged.
          if (!isPremium) {
            return {
              ...rec,
              // Replace the audit blob with student-readable prose built from it.
              reasoning: formatFreeReasoning({
                auditReasoning: rec.reasoning,
                careerTitle: isArabic && career?.titleAr ? career.titleAr : (career?.title ?? ''),
                overallScore: rec.overallMatchScore,
                language: isArabic ? 'ar' : 'en',
              }),
              career: localizedCareer,
              wefSkillTags,
              // Composed here, not read from the row. The stored action_steps are
              // two English sentences frozen at generate time — see
              // buildFreeActionSteps for why that is the wrong moment to pick a
              // language. The column is still written and still the audit record;
              // it is just no longer what the report renders.
              actionSteps: buildFreeActionSteps(
                localizedCareer?.educationLevel ?? rec.requiredEducation,
                localizedCareer?.requiredSkills,
                stepsLanguage,
              ),
              // No LLM narrative for free — that stays premium.
              premiumReasoning: null,
              pdfLocked: true,
            };
          }

          // Premium assessment missing RIASEC data (did not enter the LLM branch
          // above): keep the prior heuristic "Why This Career?" fallback so the
          // premium report still renders prose. Unchanged from before this
          // free-tier change.
          let fallbackReasoning: string | undefined;
          if (assessment && career) {
            try {
              fallbackReasoning = generateEnhancedReasoning({
                assessment,
                career,
                overallScore: rec.overallMatchScore,
                language: narrativeLanguage,
              });
            } catch (error) {
              // Never let prose generation break the recommendations response.
              console.error('[Premium Fallback] Error generating reasoning for career:', career.id, error);
            }
          }
          return {
            ...rec,
            career: localizedCareer,
            wefSkillTags,
            // SAME STORED-ENGLISH PROBLEM AS THE FREE BRANCH, and this is the
            // path that produced it in a PDF: a premium assessment without RIASEC
            // never reaches generateEnhancedActionSteps, so it has no
            // premiumActionSteps and the report falls back to rec.actionSteps —
            // the two sentences frozen in English at generate time. Premium is
            // also the only tier that can download a PDF (the free branch sets
            // pdfLocked), so this branch, not the free one, is what an Arabic
            // premium report shows.
            actionSteps: buildFreeActionSteps(
              localizedCareer?.educationLevel ?? rec.requiredEducation,
              localizedCareer?.requiredSkills,
              stepsLanguage,
            ),
            premiumReasoning: fallbackReasoning,
          };
        })
      );

      // Apply Arabic sector-name and country-name substitutions to the reasoning
      // field when the client is in Arabic mode.  Premium narratives
      // (premiumReasoning) are already generated in the right language, so we
      // only need to patch the stored English reasoning text.
      const needsLocalization = sectorArMap || (countryNameEn && countryNameAr);
      const localized = needsLocalization
        ? enriched.map((rec: any) => {
            if (!rec.reasoning) return rec;
            let localizedReasoning: string = rec.reasoning;
            // 1. Substitute sector names (e.g. "Technology" → "التكنولوجيا")
            if (sectorArMap) {
              sectorArMap.forEach((ar, en) => {
                const pattern = new RegExp(`\\b${escapeRegExp(en)}\\b`, "gi");
                localizedReasoning = localizedReasoning.replace(pattern, ar);
              });
            }
            // 2. Substitute country name (e.g. "UAE" → "الإمارات")
            if (countryNameEn && countryNameAr) {
              const countryPattern = new RegExp(`\\b${escapeRegExp(countryNameEn)}\\b`, "gi");
              localizedReasoning = localizedReasoning.replace(countryPattern, countryNameAr);
            }
            return localizedReasoning !== rec.reasoning
              ? { ...rec, reasoning: localizedReasoning }
              : rec;
          })
        : enriched;

      res.json(localized);
    } catch (error) {
      console.error("Error fetching recommendations:", error);
      res.status(500).json({ message: "Failed to fetch recommendations" });
    }
  });

  // PDF Report Generation using Puppeteer
  app.get("/api/recommendations/pdf/:assessmentId", pdfLimiter, async (req: any, res) => {
    let browser: any = null;
    try {
      const assessment = await storage.getAssessmentById(req.params.assessmentId);
      if (!assessment) {
        // Anti-enumeration: same 403 as the not-owned case below so a missing
        // assessment is indistinguishable from one the caller doesn't own.
        return res.status(403).json({ message: "Unauthorized to access this report" });
      }

      // Authorization check (H1): verify ownership, including the guest case.
      // The previous guard was `assessment.userId && (...)`, so for a GUEST
      // assessment (assessment.userId null) it short-circuited to false and ran
      // no check at all — serving the student's PDF report (name, school,
      // scores) to anyone who knew or guessed the assessment ID. Add the guest
      // branch and fail closed, mirroring the C2/C4 ownership gate.
      const guestToken = req.query.guestToken || req.cookies?.guest_token;
      let owns = false;
      if (assessment.userId) {
        owns = req.isAuthenticated() && req.user.userId === assessment.userId;
      } else {
        owns = !!guestToken && guestToken === assessment.guestSessionId;
      }
      // Staff of this student's school, or a superadmin, may download the one
      // report they can already get inside the bulk export.
      if (!owns && (await staffMayReadAssessment(req, assessment))) {
        owns = true;
      }
      if (!owns) {
        return res.status(403).json({ message: "Unauthorized to access this report" });
      }

      // TIER GATE: the downloadable PDF is a SOLD feature, and that is the whole
      // reason. en/pricing.json tierSelection.individual.feature8 —
      // "Downloadable PDF report" — lists it as feature 8 of the $10 individual
      // tier, in both locales. Removing this gate deletes a priced feature; it
      // is a pricing decision, not a cleanup.
      //
      // THE REASON THIS COMMENT USED TO GIVE IS DEAD, and is recorded here
      // because it argued for the opposite conclusion. It said free-tier
      // narrative was "withheld from GET /api/recommendations, so a rendered PDF
      // would carry blank narrative sections". That stopped being true when the
      // free narrative became formatted rather than withheld (:517-543,
      // services/freeNarrative.ts): ResultsPrint reads the same endpoint and
      // falls back to rec.reasoning, and every premium-only block is already
      // gated individually, so a free PDF would render coherently today with
      // blocks omitted rather than blank.
      //
      // So the technical justification dissolved while the gate stayed correct
      // for a different reason. Anyone reading the old comment against the
      // current code concluded the gate was unmotivated and should be removed —
      // which would have quietly given away a paid feature. Do not restore a
      // technical rationale here; if this gate is ever removed it should be
      // because pricing changed.
      //
      // Mirrors the premium-feature 403 returned by the career-reasoning /
      // education-pathways endpoints below.
      if (!isPremiumAssessment(assessment.assessmentType)) {
        return res.status(403).json({
          message: "PDF report is a premium feature",
          isPremium: false,
        });
      }

      // Import Puppeteer
      const puppeteer = await import("puppeteer");

      // Respect PUPPETEER_EXECUTABLE_PATH if the deploy env pins a specific
      // binary. Otherwise omit executablePath entirely and let Puppeteer use the
      // browser it manages itself (installed by `puppeteer browsers install`).
      // Deliberately NOT falling back to a `which chromium` lookup: that would
      // silently render with an unknown system Chrome version, and a base-image
      // change could flip which binary is used with no signal.
      const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

      // Launch headless browser
      // Note: --no-sandbox is required in containerized environments like Replit
      // Security is maintained through strict URL validation below
      browser = await puppeteer.default.launch({
        headless: true,
        ...(executablePath ? { executablePath } : {}),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      });

      const page = await browser.newPage();

      // Listen for the console marker ResultsPrint.tsx emits when a career's
      // narrative did not get real LLM content — either the 28s safety net
      // fired (slow render) or a career-reasoning fetch failed fast
      // (401/403/429/503/500) and settled well before that timeout. This
      // route previously had no listener at all, so a degraded single-report
      // PDF was indistinguishable from a good one except by reading the
      // rendered text — see FOLLOWUP.md and shared/pdfNarrativeDegradation.ts.
      let narrativeDegraded = false;
      page.on('console', (msg: any) => {
        if (msg.type() === 'warning' && isNarrativeDegradedMessage(msg.text())) {
          narrativeDegraded = true;
        } else if (msg.type() === 'error') {
          // componentDidCatch's own console.error was previously invisible here —
          // this listener only ever checked for the one narrative-degraded warning
          // string, so a crashed render logged nothing this route could see.
          console.error(`[SingleReportExport] console.error during render for assessment ${assessment.id}:`, msg.text());
        }
      });
      // Catches an uncaught exception thrown during React render (e.g. the
      // App.tsx ErrorBoundary tripping) that never reaches console.error, or
      // reaches it as a page-level error rather than a React one. See the
      // matching listener in admin.routes.ts's bulk export loop for why this was
      // previously invisible: __REPORT_READY__ is a bare window global that is
      // never reset to false, so a crash occurring after readiness was already
      // signalled still satisfies the waitForFunction below, and Puppeteer
      // proceeds to page.pdf() capturing the ErrorBoundary fallback instead of
      // the report — with nothing in this route's log to say so.
      page.on('pageerror', (err: Error) => {
        console.error(`[SingleReportExport] uncaught render error for assessment ${assessment.id}:`, err.stack || err);
      });

      // Navigate to print-optimized page
      const baseUrl = process.env.NODE_ENV === 'production' 
        ? `https://${req.get('host')}`
        : `http://localhost:${process.env.PORT || 5000}`;
      
      // Include guest token if this is a guest assessment
      const guestTokenParam = assessment.guestSessionId ? `&guestToken=${assessment.guestSessionId}` : '';
      // Mint a short-lived token scoped to THIS assessment so the headless
      // browser (which carries no session cookie) can authorize the print
      // page's data fetches. Ownership has already been verified above, so it
      // is safe to mint here. Additive to the guest path — both coexist.
      const printToken = mintPrintToken(assessment.id);
      const printTokenParam = `&printToken=${encodeURIComponent(printToken)}`;
      // Resolve language for PDF rendering:
      // 1. Honour explicit ?lang= from the download request (allowlisted)
      // 2. Fall back to stored user preference
      // 3. Default to "en"
      const ALLOWED_LANGS = ["en", "ar"] as const;
      type AllowedLang = typeof ALLOWED_LANGS[number];
      const requestedLang = typeof req.query.lang === "string" ? req.query.lang.toLowerCase() : null;
      let pdfLang: AllowedLang = "en";
      if (requestedLang && (ALLOWED_LANGS as readonly string[]).includes(requestedLang)) {
        pdfLang = requestedLang as AllowedLang;
      } else if (assessment.userId) {
        const pdfUser = await storage.getUser(assessment.userId);
        const storedLang = pdfUser?.preferredLanguage ?? "";
        pdfLang = (ALLOWED_LANGS as readonly string[]).includes(storedLang) ? (storedLang as AllowedLang) : "en";
      }
      const printUrl = `${baseUrl}/print/results?assessmentId=${assessment.id}${guestTokenParam}${printTokenParam}&lang=${pdfLang}`;
      
      // SECURITY: Comprehensive URL validation to prevent SSRF attacks
      try {
        const parsedUrl = new URL(printUrl);
        
        // Only allow http/https protocols (block file://, data://, javascript://, etc.)
        if (!['http:', 'https:'].includes(parsedUrl.protocol)) {
          throw new Error('Only http/https protocols are allowed');
        }
        
        // Enforce port restriction to prevent port scanning
        const allowedPort = process.env.PORT || '5000';
        const urlPort = parsedUrl.port || (parsedUrl.protocol === 'https:' ? '443' : '80');
        // Allow our app port or standard https (443) for production deployments
        const allowedPorts = [allowedPort, '443', '80', ''];
        if (!allowedPorts.includes(parsedUrl.port)) {
          throw new Error(`Port ${urlPort} is not allowed`);
        }
        
        // Build allowed hosts list (production runs on Render at futurepath.ae)
        const allowedHosts = ['localhost', '127.0.0.1'];
        const targetHost = parsedUrl.hostname.toLowerCase();

        // Our production host(s): the custom domain and Render's default *.onrender.com
        const isProductionHost = targetHost === 'futurepath.ae' ||
                                 targetHost === 'www.futurepath.ae' ||
                                 targetHost.endsWith('.onrender.com');

        // Allow the current request host when it is one of our own production hosts
        // or a local dev host. baseUrl is derived from req.get('host'), so this is
        // what legitimately drives printUrl in production on Render.
        const reqHost = req.get('host')?.split(':')[0]?.toLowerCase();
        const isReqHostAllowed = !!reqHost && (
          reqHost === 'futurepath.ae' ||
          reqHost === 'www.futurepath.ae' ||
          reqHost.endsWith('.onrender.com') ||
          reqHost === 'localhost' ||
          reqHost === '127.0.0.1'
        );
        if (isReqHostAllowed && reqHost && targetHost === reqHost) {
          allowedHosts.push(reqHost);
        }

        if (!allowedHosts.includes(targetHost) && !isProductionHost) {
          throw new Error('Host not in allowed list');
        }

        // Block attempts to use IP representation tricks
        const host = targetHost;
        if (host.includes('0x') || host.includes('%') || host.includes('::')) {
          throw new Error('IP representation tricks are not allowed');
        }
        
        // Block private/internal IP ranges in numeric form
        const ipPatterns = [
          /^10\./,                    // 10.0.0.0/8
          /^172\.(1[6-9]|2[0-9]|3[01])\./, // 172.16.0.0/12
          /^192\.168\./,              // 192.168.0.0/16
          /^169\.254\./,              // Link-local
          /^0\./,                     // 0.0.0.0/8
        ];
        if (ipPatterns.some(pattern => pattern.test(parsedUrl.hostname))) {
          throw new Error('Private IP ranges are not allowed');
        }
      } catch (e) {
        console.error('URL validation failed:', e);
        return res.status(400).json({ message: "Invalid PDF URL" });
      }
      
      // Wait only for the HTML document, not network idle: the print page keeps
      // fetching i18n locale JSON (and may poll LLM narratives) well past 30s, so
      // 'networkidle0' is never satisfied and goto times out. The real readiness
      // signal is window.__REPORT_READY__, which the print page sets only after
      // translations and report data have loaded (see waitForFunction below).
      await page.goto(printUrl, {
        waitUntil: 'domcontentloaded',
        timeout: PDF_GOTO_TIMEOUT_MS,
      });

      // Wait for report data to be fully loaded (set by the client once i18n
      // locale JSON is loaded and narratives have settled). 30s safety net.
      await page.waitForFunction(() => (window as any).__REPORT_READY__ === true, {
        timeout: PDF_WAIT_FOR_READY_TIMEOUT_MS,
      });

      // Generate PDF
      const pdfBuffer = await page.pdf({
        format: 'A4',
        printBackground: true,
        preferCSSPageSize: true,
      });

      await browser.close();

      // Validate PDF buffer
      if (!pdfBuffer || pdfBuffer.length === 0) {
        console.error("PDF buffer is empty or invalid");
        return res.status(500).json({ message: "PDF generation failed - empty buffer" });
      }

      console.log(`PDF generated successfully: ${pdfBuffer.length} bytes`);

      // Set response headers
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="career-report-${assessment.id}.pdf"`);
      // Machine-readable degradation signal — queryable/loggable without ever
      // opening the PDF. See the console listener above for what sets this.
      res.setHeader("X-Report-Narrative-Degraded", narrativeDegraded ? "true" : "false");
      if (narrativeDegraded) {
        console.warn(`[PDF] Narrative degraded for assessment ${assessment.id} — AI insights may be incomplete`);
      }

      // Send PDF as binary buffer
      res.send(Buffer.from(pdfBuffer));
    } catch (error) {
      console.error("Error generating PDF:", error);
      // Make sure we close the browser even on error
      try {
        if (browser) await browser.close();
      } catch (closeError) {
        console.error("Error closing browser:", closeError);
      }
      res.status(500).json({ message: "Failed to generate PDF report" });
    }
  });

  // Career Reasoning - LLM-generated "Why This Career?" narrative for premium reports
  // Protected with rate limiting to prevent LLM abuse
  app.get("/api/recommendations/:assessmentId/career-reasoning/:careerId", printableRecommendationsLimiter, async (req: any, res) => {
    try {
      const { assessmentId, careerId } = req.params;

      const assessment = await storage.getAssessmentById(assessmentId);
      if (!assessment) {
        return res.status(404).json({ message: "Assessment not found" });
      }

      // AUTHORIZATION: Verify ownership - must be authenticated user OR valid guest token
      const guestToken = req.cookies?.guest_token || req.query.guestToken;
      let isAuthorized = false;

      if (assessment.userId) {
        if (typeof req.isAuthenticated === 'function' && req.isAuthenticated() && req.user) {
          const userId = req.user.userId;
          if (userId && userId === assessment.userId) {
            isAuthorized = true;
          }
        }
      } else if (guestToken && typeof guestToken === 'string' && guestToken.startsWith('guest_')) {
        const guestAssessment = await storage.getAssessmentByGuestToken(guestToken);
        if (guestAssessment && guestAssessment.id === assessmentId) {
          isAuthorized = true;
        }
      }

      // Server-side PDF render: a print token scoped to THIS assessment
      // authorizes the premium narrative read (headless browser has no cookie).
      //
      // recoveryToken is a SEPARATE, distinctly-named query param — the guest
      // report-recovery email link (mintGuestRecoveryToken) — checked through
      // the same printTokenAuthorizes verifier but never folded into
      // `printToken` itself; see that function's doc comment for why.
      if (
        !isAuthorized &&
        (printTokenAuthorizes(req.query.printToken, assessmentId) ||
          printTokenAuthorizes(req.query.recoveryToken, assessmentId))
      ) {
        isAuthorized = true;
      }

      if (!isAuthorized && (await staffMayReadAssessment(req, assessment))) {
        isAuthorized = true;
      }

      if (!isAuthorized) {
        if (assessment.userId) {
          // Signed in but not entitled is a 403, not a 401: telling a signed-in
          // student "Authentication required" for another student's report
          // names the wrong problem (seen live, 2026-11-15).
          if (req.isAuthenticated?.() && req.user) {
            return res.status(403).json({ message: "You do not have access to this assessment" });
          }
          return res.status(401).json({ message: "Authentication required to access this assessment" });
        }
        return res.status(403).json({ message: "Invalid session. Please complete the assessment first." });
      }

      // Only available for premium assessments
      if (!isPremiumAssessment(assessment.assessmentType)) {
        return res.status(403).json({
          message: "Career Reasoning is a premium feature",
          isPremium: false
        });
      }

      const career = await storage.getCareerById(careerId);
      if (!career) {
        return res.status(404).json({ message: "Career not found" });
      }

      // Get the recommendation for this career
      const allRecommendations = await storage.getRecommendationsByAssessment(assessmentId);
      const recommendation = allRecommendations.find(r => r.careerId === careerId);
      if (!recommendation) {
        return res.status(404).json({ message: "Recommendation not found for this career" });
      }

      // Resolve narrative language: an explicit ?lang= query param takes
      // priority (used by the PDF renderer so the report language matches the
      // download language), falling back to the user's stored preference.
      const langOverride = typeof req.query.lang === 'string' ? req.query.lang : null;
      let narrativeLanguage = (langOverride === 'ar' || langOverride === 'en') ? langOverride : "en";
      if (!langOverride && assessment.userId) {
        const narrativeUser = await storage.getUser(assessment.userId);
        narrativeLanguage = narrativeUser?.preferredLanguage || "en";
      }

      // Import LLM service
      const { generateCareerReasoningNarrative, isLlmServiceAvailable } = await import("../services/llmNarrativeService");

      // Serve from cache first — this works even when LLM credentials are
      // disabled (e.g. admin removed the API key after initial generation).
      const cachedNarrative = await storage.getLlmNarrativeCache(
        assessmentId, careerId, "career_reasoning", narrativeLanguage
      ).catch(() => null);

      if (cachedNarrative) {
        return res.json({
          success: true,
          careerId,
          careerTitle: career.title,
          careerReasoning: cachedNarrative,
          model: "cached",
          fromCache: true,
        });
      }

      // Cache miss — LLM must be available to generate a fresh narrative
      const llmAvailable = await isLlmServiceAvailable(storage);
      if (!llmAvailable) {
        return res.status(503).json({
          message: "AI service is not configured. Please contact the administrator.",
          llmConfigured: false
        });
      }

      // Generate career reasoning narrative (also writes to cache on success)
      const result = await generateCareerReasoningNarrative(
        storage,
        assessment,
        career,
        recommendation.overallMatchScore,
        narrativeLanguage,
        recommendation.componentBreakdown as any
      );

      if (!result.success) {
        console.error("[Career Reasoning] LLM error:", result.error);
        return res.status(500).json({
          message: "Failed to generate career reasoning",
          error: result.error
        });
      }

      res.json({
        success: true,
        careerId,
        careerTitle: career.title,
        careerReasoning: result.narrative,
        model: result.model,
        tokensUsed: result.tokensUsed,
      });
    } catch (error) {
      console.error("Error generating career reasoning:", error);
      res.status(500).json({ message: "Failed to generate career reasoning" });
    }
  });

  // Education Pathways - LLM-generated university/program recommendations
  // Protected with rate limiting to prevent LLM abuse
  app.get("/api/recommendations/:assessmentId/education-pathways/:careerId", printableRecommendationsLimiter, async (req: any, res) => {
    try {
      const { assessmentId, careerId } = req.params;

      const assessment = await storage.getAssessmentById(assessmentId);
      if (!assessment) {
        return res.status(404).json({ message: "Assessment not found" });
      }

      // AUTHORIZATION: Verify ownership - must be authenticated user OR valid guest token
      const guestToken = req.cookies?.guest_token || req.query.guestToken;
      let isAuthorized = false;

      if (assessment.userId) {
        // User-owned assessment: require proper authentication
        if (typeof req.isAuthenticated === 'function' && req.isAuthenticated() && req.user) {
          const userId = req.user.userId;
          if (userId && userId === assessment.userId) {
            isAuthorized = true;
          }
        }
      } else if (guestToken && typeof guestToken === 'string' && guestToken.startsWith('guest_')) {
        // Guest assessment: validate token format and lookup session
        const guestAssessment = await storage.getAssessmentByGuestToken(guestToken);
        if (guestAssessment && guestAssessment.id === assessmentId) {
          isAuthorized = true;
        }
      }

      // If neither authenticated user nor valid guest, require auth
      if (!isAuthorized && (await staffMayReadAssessment(req, assessment))) {
        isAuthorized = true;
      }

      if (!isAuthorized) {
        // Determine appropriate error based on context
        if (assessment.userId) {
          // Signed in but not entitled is a 403, not a 401: telling a signed-in
          // student "Authentication required" for another student's report
          // names the wrong problem (seen live, 2026-11-15).
          if (req.isAuthenticated?.() && req.user) {
            return res.status(403).json({ message: "You do not have access to this assessment" });
          }
          return res.status(401).json({ message: "Authentication required to access this assessment" });
        }
        return res.status(403).json({ message: "Invalid session. Please complete the assessment first." });
      }

      // Only available for premium assessments
      if (!isPremiumAssessment(assessment.assessmentType)) {
        return res.status(403).json({ 
          message: "Education Pathways is a premium feature",
          isPremium: false
        });
      }

      const career = await storage.getCareerById(careerId);
      if (!career) {
        return res.status(404).json({ message: "Career not found" });
      }

      // Get the recommendation for this career
      const recommendations = await storage.getRecommendationsByAssessment(assessmentId);
      const recommendation = recommendations.find(r => r.careerId === careerId);
      if (!recommendation) {
        return res.status(404).json({ message: "Recommendation not found for this career" });
      }

      // Resolve narrative language: an explicit ?lang= query param takes
      // priority (used by the PDF renderer so the report language matches the
      // download language), falling back to the user's stored preference.
      const langOverride = typeof req.query.lang === 'string' ? req.query.lang : null;
      let narrativeLanguage = (langOverride === 'ar' || langOverride === 'en') ? langOverride : "en";
      if (!langOverride && assessment.userId) {
        const narrativeUser = await storage.getUser(assessment.userId);
        narrativeLanguage = narrativeUser?.preferredLanguage || "en";
      }

      // Import LLM service
      const { generateEducationPathwaysNarrative, isLlmServiceAvailable } = await import("../services/llmNarrativeService");

      // Serve from cache first — this works even when LLM credentials are
      // disabled (e.g. admin removed the API key after initial generation).
      const cachedPathways = await storage.getLlmNarrativeCache(
        assessmentId, careerId, "education_pathways", narrativeLanguage
      ).catch(() => null);

      if (cachedPathways) {
        return res.json({
          success: true,
          careerId,
          careerTitle: career.title,
          educationPathways: cachedPathways,
          model: "cached",
          fromCache: true,
          caaLinks: {
            institutions: "https://caa.ae/Pages/Institutes/All.aspx",
            programs: "https://caa.ae/Pages/Programs/All.aspx"
          }
        });
      }

      // Cache miss — LLM must be available to generate a fresh narrative
      const llmAvailable = await isLlmServiceAvailable(storage);
      if (!llmAvailable) {
        return res.status(503).json({ 
          message: "AI service is not configured. Please contact the administrator.",
          llmConfigured: false
        });
      }

      // Generate education pathways narrative (also writes to cache on success)
      const result = await generateEducationPathwaysNarrative(
        storage,
        assessment,
        career,
        recommendation.overallMatchScore,
        narrativeLanguage
      );

      if (!result.success) {
        console.error("[Education Pathways] LLM error:", result.error);
        return res.status(500).json({ 
          message: "Failed to generate education pathways",
          error: result.error
        });
      }

      res.json({
        success: true,
        careerId,
        careerTitle: career.title,
        educationPathways: result.narrative,
        model: result.model,
        tokensUsed: result.tokensUsed,
        caaLinks: {
          institutions: "https://caa.ae/Pages/Institutes/All.aspx",
          programs: "https://caa.ae/Pages/Programs/All.aspx"
        }
      });
    } catch (error) {
      console.error("Error generating education pathways:", error);
      res.status(500).json({ message: "Failed to generate education pathways" });
    }
  });
}
