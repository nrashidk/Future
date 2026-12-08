import { sql } from "drizzle-orm";
import { normalizeGender, GENDER_MESSAGE } from "./gender";
import {
  check,
  date,
  index,
  unique,
  uniqueIndex,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  varchar,
  boolean,
  real,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { toDateOnlyString, validateDateOfBirth } from "./dateOfBirth";

// Session storage table - for PostgreSQL session store
export const sessions = pgTable(
  "sessions",
  {
    sid: varchar("sid").primaryKey(),
    sess: jsonb("sess").notNull(),
    expire: timestamp("expire").notNull(),
  },
  (table) => [index("IDX_session_expire").on(table.expire)],
);

// User storage table - supports OAuth and local authentication
export const users = pgTable("users", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  email: varchar("email").unique(),
  firstName: varchar("first_name"),
  lastName: varchar("last_name"),
  phone: varchar("phone"), // Phone number for checkout/contact
  profileImageUrl: varchar("profile_image_url"),
  role: varchar("role").notNull().default("user"), // 'user', 'admin'
  
  // OAuth provider tracking
  oauthProvider: varchar("oauth_provider"), // 'google', 'microsoft', or null for local auth
  oauthProviderId: varchar("oauth_provider_id"), // OAuth provider's user ID
  
  // Organization-generated student accounts
  username: varchar("username").unique(),
  passwordHash: varchar("password_hash"), // Hashed password (bcrypt/argon2)
  accountType: text("account_type").notNull().default("individual"), // 'individual', 'org_admin', 'org_student'
  isOrgGenerated: boolean("is_org_generated").notNull().default(false),

  /**
   * SET WHEN A SCHOOL DETACHED THIS STUDENT rather than erasing them, so they
   * keep the report their school paid for. NULL for everyone else.
   *
   * THIS COLUMN IS A REFUSAL, NOT A RECORD. Every READ path already degrades
   * correctly when a member row disappears — auth.routes.ts:48,
   * assessment.routes.ts:228 and recommendations.routes.ts:98 all optional-chain
   * the lookup, so a detached student keeps their existing report and simply
   * stops being treated as a school student. The CREATE path degrades the wrong
   * way: with no member row the school licence guard stops applying and the
   * free-tier cap takes over, which silently GRANTS the ability to start fresh
   * assessments.
   *
   * That grant is the thing detaching must not do. The school's consent is what
   * made processing this minor lawful, it ends when the enrolment ends, and
   * nothing has replaced it — what a 13-18 year old self-consenting should
   * require is an open product question. Detaching a graduating cohort must not
   * answer it by accident for several hundred students at once. So
   * assessment.routes.ts refuses creation while this is set, and that refusal is
   * the reason the column exists.
   *
   * Do not repurpose it as a general "inactive" flag: anything that reads it as
   * a soft-delete will eventually be tempted to clear it in bulk.
   */
  detachedAt: timestamp("detached_at"),
  /** Denormalised so the account can still say which school it left, after the
   *  membership row is gone. Same reason as organization_consents.organizationName. */
  detachedFromOrganizationName: text("detached_from_organization_name"),
  
  // Premium subscription
  isPremium: boolean("is_premium").notNull().default(false),
  purchasedLicenses: integer("purchased_licenses").default(0), // Track purchased assessment licenses
  stripeCustomerId: varchar("stripe_customer_id"),
  paymentDate: timestamp("payment_date"),
  
  // Activity tracking
  lastLoginAt: timestamp("last_login_at"), // Track last login time for activity status
  failedLoginAttempts: integer("failed_login_attempts").notNull().default(0),
  lockedUntil: timestamp("locked_until"), // Account temporarily locked after repeated failures
  
  // Language preference
  preferredLanguage: varchar("preferred_language", { length: 5 }).default("en"), // 'en' or 'ar'

  /**
   * EMAIL CONFIRMATION, for an account a parent registered themselves.
   *
   * `emailConfirmationDueAt` is set by POST /api/register/parent and by
   * nothing else: the moment by which the parent must have clicked the link
   * in the confirmation mail. NULL on every other account -- school students,
   * school admins, buyers and every account older than 2026-11-13 -- and NULL
   * means "confirmation was never asked of this account", NOT "unconfirmed".
   * `emailConfirmedAt` is when the link was used.
   *
   * WHY IT EXISTS. This account holds a minor's name, date of birth and
   * grade against an address nobody has proved they own. A mistyped address
   * is a child's record nobody can ever recover or erase by themselves. So
   * an account that is past its due date, still unconfirmed, and has not
   * paid is ERASED by the same sweep that removes expired guest assessments
   * (services/emailConfirmation.ts). A paid account is never swept: a card
   * payment is stronger evidence of a real person than a clicked link.
   * shared/emailConfirmation.ts is the rule.
   */
  emailConfirmationDueAt: timestamp("email_confirmation_due_at"),
  emailConfirmedAt: timestamp("email_confirmed_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("users_oauth_provider_idx").on(table.oauthProvider, table.oauthProviderId),
]);

export const usersRelations = relations(users, ({ many, one }) => ({
  assessments: many(assessments),
  uploadedFiles: many(files),
  organizationMembership: one(organizationMembers, {
    fields: [users.id],
    references: [organizationMembers.userId],
  }),
  ownedOrganization: one(organizations, {
    fields: [users.id],
    references: [organizations.adminUserId],
  }),
  passwordResetTokens: many(passwordResetTokens),
}));

// Password Reset Tokens - for secure password reset flow
export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  token: varchar("token").notNull().unique(), // Cryptographically secure random token
  expiresAt: timestamp("expires_at").notNull(), // Token expiration (typically 1 hour)
  usedAt: timestamp("used_at"), // When the token was used (null if not used)
  createdAt: timestamp("created_at").defaultNow(),
});

export const passwordResetTokensRelations = relations(passwordResetTokens, ({ one }) => ({
  user: one(users, {
    fields: [passwordResetTokens.userId],
    references: [users.id],
  }),
}));

/**
 * EMAIL CONFIRMATION TOKENS — the link a parent clicks to keep the account.
 *
 * Deliberately NOT password_reset_tokens with a purpose column: a
 * confirmation link is mailed to an address nobody has verified, and a row
 * in that table is what the reset route accepts to SET A PASSWORD. Two
 * tables means a confirmation link can never be spent as a reset.
 *
 * Only the SHA-256 of the token is stored. The value is in the mail and
 * nowhere else, so a read of this table cannot confirm anybody.
 * Cascades with the user, like the reset tokens above.
 */
export const emailConfirmationTokens = pgTable("email_confirmation_tokens", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: varchar("token_hash").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("email_confirmation_tokens_user_idx").on(table.userId),
]);

/**
 * SCHOOL SETUP TOKENS — the first way into an account nobody chose a password
 * for.
 *
 * A group purchase mints the buyer's account server-side, so there is no
 * password they know. Until now the generated one was rendered once on the
 * checkout success screen and never sent anywhere: close the tab, or have the
 * webhook complete the purchase while the browser never came back, and the
 * only route in was "Forgot password". That is a recovery flow standing in for
 * an onboarding one, and it was reached by a real buyer on 2026-11-09.
 *
 * Deliberately NOT password_reset_tokens, though the shape is copied from it.
 * Three differences that matter: this one lives 7 days rather than 1 hour,
 * because it is sent before the buyer has any reason to be watching their
 * inbox; it may be re-sent by a superadmin, which a reset token never is; and
 * `sentAt`/`sentCount` are the only evidence the system holds about whether
 * the mail went out at all, which is what the superadmin setup column reads.
 * Overloading the reset table would have meant a reset request silently
 * invalidating a setup link, or the reverse.
 *
 * WHAT IT CANNOT TELL YOU: that the mail was DELIVERED. `usedAt` proves the
 * link was clicked; a null `usedAt` means unused, which covers a bounce, a
 * spam folder and an unopened inbox alike. Distinguishing those needs Resend's
 * delivery webhooks, which are not wired. The superadmin column says "not
 * used" rather than "not delivered" for exactly this reason.
 */
export const schoolSetupTokens = pgTable("school_setup_tokens", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  // The organization this token sets up. Nullable because a token is minted
  // inside the Stripe purchase transaction, where the organization may not
  // exist yet on the individual path -- the same reason organizations.country_id
  // is nullable.
  organizationId: varchar("organization_id").references(() => organizations.id, { onDelete: "cascade" }),
  token: varchar("token").notNull().unique(),
  expiresAt: timestamp("expires_at").notNull(),
  usedAt: timestamp("used_at"),
  // When the mail was last handed to Resend, and how many times. A resend
  // updates these and leaves the token itself alone, so a buyer who finally
  // opens the first mail is not sent to a dead link.
  sentAt: timestamp("sent_at"),
  sentCount: integer("sent_count").notNull().default(0),
  // WHAT HAPPENED TO THE MAIL AFTER RESEND TOOK IT, which `sentAt` cannot say.
  // `sentAt` records that Resend ACCEPTED the message; a bounce, a spam folder
  // and an unopened inbox were all indistinguishable from each other and from
  // delivery. These three are filled by Resend's webhook and by nothing else.
  //
  // providerMessageId is the join key: Resend's own id for the message,
  // captured at send. A webhook event for an id we do not hold is another
  // mail entirely (a password reset, say) and is ignored.
  providerMessageId: varchar("provider_message_id"),
  // null = no webhook event has arrived. See shared/emailDelivery.ts for the
  // values and, more importantly, for the rule about which one may replace
  // which: Resend does not guarantee event order.
  deliveryStatus: varchar("delivery_status"),
  deliveryStatusAt: timestamp("delivery_status_at"),
  /** The provider's reason on a bounce or complaint. Null otherwise. */
  deliveryDetail: varchar("delivery_detail"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  /**
   * DECLARED HERE AS WELL AS IN MIGRATION 036, with the same name, for the
   * reason CLAUDE.md records about CHECK constraints — and it applies to
   * indexes identically. `schema-push.mjs` builds the harness from THESE
   * definitions and marks every migration applied without running it, so an
   * index that lives only in the .sql is live in production and ABSENT from
   * the harness.
   *
   * It was absent. Found on 2026-11-10 by inserting two rows with the same
   * provider_message_id against the harness: production refuses the second
   * with 23505 and the harness accepted it. Every assertion in
   * resend-webhook.mjs had been passing against a table more permissive than
   * the real one — the dangerous direction.
   *
   * PARTIAL, and the `.where` is not decoration: every token minted but not
   * yet sent carries a null here. Postgres permits many nulls under a plain
   * unique index too, so the behaviour is the same — but the predicate states
   * the intent and keeps the index to the rows that have an id.
   */
  uniqueIndex("school_setup_tokens_provider_msg_idx")
    .on(table.providerMessageId)
    .where(sql`${table.providerMessageId} IS NOT NULL`),
]);

export const schoolSetupTokensRelations = relations(schoolSetupTokens, ({ one }) => ({
  user: one(users, {
    fields: [schoolSetupTokens.userId],
    references: [users.id],
  }),
  organization: one(organizations, {
    fields: [schoolSetupTokens.organizationId],
    references: [organizations.id],
  }),
}));

// Organizations (Schools/Institutions)
export const organizations = pgTable("organizations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(),
  adminUserId: varchar("admin_user_id").notNull().references(() => users.id),
  logoUrl: text("logo_url"), // School logo URL
  
  // License tracking
  totalLicenses: integer("total_licenses").notNull(),
  usedLicenses: integer("used_licenses").notNull().default(0),
  isUnlimitedLicenses: boolean("is_unlimited_licenses").notNull().default(false), // Superadmin can create orgs with unlimited licenses
  
  // Reward credits from quiz contributions (5 approved questions = 1 assessment credit)
  rewardCredits: integer("reward_credits").notNull().default(0), // Allocated by superadmin
  rewardCreditsUsed: integer("reward_credits_used").notNull().default(0),
  pendingRewardCredits: integer("pending_reward_credits").notNull().default(0), // Approved but not yet allocated
  yearlyContributionCount: integer("yearly_contribution_count").notNull().default(0), // Reset yearly, max 50/year
  lastContributionResetYear: integer("last_contribution_reset_year"), // Year of last reset (e.g., 2025)
  
  // Settings
  passwordComplexity: text("password_complexity").notNull().default("medium"), // 'easy', 'medium', 'strong'
  countryId: varchar("country_id"), // Optional pre-filled country for all students
  curriculum: text("curriculum"), // Selected curriculum for this school (e.g., 'MOE National', 'CBSE', 'IB', 'American')
  
  // Payment info
  purchaseDate: timestamp("purchase_date").defaultNow(),
  stripePaymentId: varchar("stripe_payment_id"),
  amountPaid: real("amount_paid"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const organizationsRelations = relations(organizations, ({ one, many }) => ({
  admin: one(users, {
    fields: [organizations.adminUserId],
    references: [users.id],
  }),
  country: one(countries, {
    fields: [organizations.countryId],
    references: [countries.id],
  }),
  members: many(organizationMembers),
  files: many(files),
}));

// Organization Members (Students in schools)
export const organizationMembers = pgTable("organization_members", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: varchar("organization_id").notNull().references(() => organizations.id),
  userId: varchar("user_id").notNull().unique().references(() => users.id), // User can only belong to one organization
  
  // Student information (can be pre-filled by school admin)
  studentId: text("student_id"), // School's own student ID
  studentName: text("student_name"), // Pre-filled student name
  // The school-recorded date of birth. It REPLACED a student_age column, dropped
  // in server/migrations/017_drop_student_age.sql: an age is wrong within twelve
  // months of being written, a birth date is not. The assessment derives age
  // from this at assessment time and anchors it to the row.
  //
  // `mode: "string"` is EXPLICIT, not decorative. It happens to be drizzle's
  // default for date(), but the alternative — mode: "date" — would hand every
  // caller a JS Date, and a birth date routed through one becomes an instant
  // that renders as the previous day west of Greenwich, moving a student's
  // birthday and their derived age by a day. shared/dateOfBirth.ts works in
  // 'YYYY-MM-DD' strings for exactly this reason; this keeps the column and that
  // module speaking the same language. Do not change it to "date".
  //
  // NULLABLE AT THE COLUMN, REQUIRED FOR STUDENTS AT THE TABLE. Admin rows share
  // this table and have no DOB (the four write sites listed at the check()
  // below), so a per-column .notNull() is wrong here for the same reason it was
  // wrong for name/gender/grade. The requirement is student-only, so it is
  // expressed as the role-scoped organization_members_student_dob_check() below
  // instead — added once the existing student rows had been filled by their
  // schools (server/migrations/016_require_student_date_of_birth.sql). This
  // column stays nullable in Drizzle terms and that is not a gap.
  dateOfBirth: date("date_of_birth", { mode: "string" }),
  studentGender: text("student_gender"), // Pre-filled student gender ('male' or 'female')
  grade: text("grade"), // Pre-filled grade ('grade8', 'grade9', etc.)
  role: text("role").notNull().default("student"), // 'student' or 'admin'
  isPrimaryAdmin: boolean("is_primary_admin").notNull().default(false), // True for the original admin created with the organization
  
  /**
   * WHICH FUND PAID FOR THIS ENROLMENT — 'paid' | 'reward', students only.
   *
   * The counters on organizations are DERIVED FROM THIS COLUMN, not incremented:
   * used_licenses is COUNT(role='student' AND license_source='paid') and
   * reward_credits_used is the same count for 'reward'
   * (storage.recomputeOrganizationLicenseUsage). A counter that is SET from a
   * COUNT cannot drift, which is the reason this column exists.
   *
   * IT EXISTS BECAUSE THE COUNT ALONE CANNOT ANSWER THE QUESTION. Enrolment
   * spends a reward credit when the school has one and a paid licence otherwise,
   * and those hit two different counters — but the roster looks identical either
   * way. Before this column the removal paths did a flat -1 on used_licenses
   * regardless, so removing a reward-funded student refunded a paid seat the
   * school never spent while the reward credit stayed spent forever, and nothing
   * could tell the two apart afterwards.
   *
   * WRITTEN IN THE SAME TRANSACTION AS THE ROW, and that is load-bearing rather
   * than tidy: consumption used to run as a separate statement AFTER
   * createUserWithCredentials had already committed, so a failure between them
   * left a student enrolled against no licence. Choosing the fund inside the
   * transaction, with the organization row locked, closes that and the
   * check-then-act capacity race together.
   *
   * NULLABLE AT THE COLUMN, REQUIRED FOR STUDENTS AT THE TABLE — the same split,
   * for the same reason, as date_of_birth above. School admins share this table
   * and consume no licence (superadmin.routes.ts:501, :903), so a per-column
   * .notNull() would be wrong. The requirement is student-only and lives in the
   * role-scoped check() below.
   */
  licenseSource: text("license_source"),

  // Quota tracking
  hasCompletedAssessment: boolean("has_completed_assessment").notNull().default(false),
  assessmentCompletedAt: timestamp("assessment_completed_at"),
  isLocked: boolean("is_locked").notNull().default(false),
  /**
   * The school has allowed this student ONE more assessment at a grade they
   * already have a report for (migration 040). Cleared when that assessment
   * is started. False for everyone by default: repeating spends a licence
   * from the school's pool, so it is the school's decision, not the student's.
   */
  repeatAllowed: boolean("repeat_allowed").notNull().default(false),
  /**
   * A LICENCE ALLOCATED TO THIS STUDENT, NOT YET USED (owner, 2026-12-08,
   * migration 050). Set when the school allocates one; cleared in the same
   * transaction that charges it, when the report is generated. NULL means
   * none is held. A student without one cannot start an assessment and gets
   * no report; a school cannot allocate more than it has free, so its
   * reports can never outnumber its licences. Students only; an unlimited
   * school does not need one.
   */
  licenceAllocatedAt: timestamp("licence_allocated_at"),

  // Admin actions audit
  passwordLastResetBy: varchar("password_last_reset_by"),
  passwordLastResetAt: timestamp("password_last_reset_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // Student rows must carry name, gender and grade; admin rows are exempt.
  //
  // This table holds both students and school admins, and the four admin-creating
  // write sites have no name, gender or grade to supply (superadmin.routes.ts:453
  // and :835, storage.ts:2283, seed.ts:3258). A per-column .notNull() would break
  // all four for a rule that only ever applied to students, so the requirement is
  // expressed here, keyed on `role`.
  //
  // There is no age field here to require. 014 excluded student_age from this
  // CHECK as UNRECOVERABLE — "no form has ever collected it and there is no DOB
  // column to derive it from" — and closed with "Revisit only if a DOB column is
  // ever added". date_of_birth above is that column, and the revisit dropped
  // student_age outright (server/migrations/017_drop_student_age.sql) rather than
  // requiring it: age is derived from the birth date at assessment time, never
  // stored on the member row.
  //
  // date_of_birth is not in THIS check either. It is required by a second,
  // separate check() below rather than by widening this one — see
  // docs/v2-phase4-step4-recon.md §1c.
  //
  // Name matches that migration's constraint exactly, so db:push sees no drift.
  check(
    "organization_members_student_demographics_check",
    sql`${table.role} <> 'student' OR (${table.studentName} IS NOT NULL AND ${table.studentGender} IS NOT NULL AND ${table.grade} IS NOT NULL)`,
  ),
  // Student rows must also carry a date of birth; admin rows are exempt, for the
  // same reason and via the same `role <> 'student'` short-circuit as above.
  //
  // A SECOND CONSTRAINT RATHER THAN A WIDER FIRST ONE, deliberately. Adding
  // date_of_birth to the check above would mean DROP + ADD on a constraint that
  // is already applied and convalidated in production; the drop is the risky
  // half, since for the duration of that transaction the name/gender/grade
  // guarantee is off. This is purely additive. See
  // docs/v2-phase4-step4-recon.md §1c.
  //
  // PRESENCE ONLY, no range bound: a plausibility bound wants to be relative to
  // today, and CURRENT_DATE is STABLE not IMMUTABLE, so Postgres rejects it in a
  // CHECK. Plausibility lives at the write boundary in shared/dateOfBirth.ts
  // (MIN_STUDENT_AGE_YEARS / MAX_STUDENT_AGE_YEARS), where a bad value is a 400
  // an admin can read rather than a raw 23514. Same split 013 chose for grade.
  //
  // Name matches server/migrations/016_require_student_date_of_birth.sql exactly,
  // so db:push sees no drift.
  check(
    "organization_members_student_dob_check",
    sql`${table.role} <> 'student' OR ${table.dateOfBirth} IS NOT NULL`,
  ),
  // Student rows must record which fund paid for them; admin rows are exempt via
  // the same `role <> 'student'` short-circuit as the two checks above, because
  // admins consume no licence.
  //
  // A THIRD CONSTRAINT RATHER THAN A WIDER SECOND ONE, for the reason 016's
  // header gives at length: widening means DROP + ADD on a constraint already
  // applied and convalidated in production, and the DROP is the risky half. This
  // is purely additive.
  //
  // The domain is checked here rather than as a pg enum so that adding a future
  // fund type is an ALTER of one constraint, not a type migration. The counter
  // that derives from it (storage.recomputeOrganizationLicenseUsage) reads these
  // two literals, so a new value needs a change in both places — which is the
  // point of keeping them this close together.
  //
  // Name matches server/migrations/024_organization_members_license_source.sql
  // exactly, so db:push sees no drift.
  check(
    "organization_members_student_license_source_check",
    sql`${table.role} <> 'student' OR ${table.licenseSource} IN ('paid', 'reward')`,
  ),
]);

export const organizationMembersRelations = relations(organizationMembers, ({ one }) => ({
  organization: one(organizations, {
    fields: [organizationMembers.organizationId],
    references: [organizations.id],
  }),
  user: one(users, {
    fields: [organizationMembers.userId],
    references: [users.id],
  }),
}));

/**
 * THE LICENCE LEDGER — one row per licence actually spent.
 *
 * This table is the accounting record for both populations, and it replaces
 * two different mechanisms that disagreed with each other:
 *
 *   SCHOOLS counted a licence as spent the moment a student was ENROLLED.
 *   organizations.used_licenses was not a stored total at all, it was
 *   recomputed by counting student rows (storage.recomputeOrganizationLicense-
 *   Usage). A school that enrolled 200 and saw 150 finish had still spent 200,
 *   and each enrolled student was capped at one assessment for life with no
 *   route anywhere to reset it. There was no second year to sell.
 *
 *   SELF-PAYERS had users.purchased_licenses incremented on purchase and
 *   NOTHING counted consumption. assessmentLimitFor() returned Infinity for
 *   any premium account. One purchase bought unlimited assessments.
 *
 * Now a licence is spent when a REPORT IS GENERATED, for everyone, and this
 * is where that is written. Enrolling costs nothing, abandoning a half-finished
 * assessment costs nothing, and a student who leaves takes nothing with them:
 * the licence was never attached to them, only to the pool.
 *
 * DERIVED COUNTERS STAY DERIVED. organizations.used_licenses and
 * .reward_credits_used are still recomputed rather than incremented, but they
 * now count rows here instead of counting enrolments. Keeping them derived is
 * deliberate: a stored counter and a ledger that disagree is a class of bug
 * that cannot happen if the counter is only ever a SELECT over the ledger.
 *
 * ONE ROW PER ASSESSMENT, AT THE DATABASE. assessment_id is .unique(), which
 * is what makes report regeneration free rather than double-charging. The
 * generate endpoint is re-runnable by design (it re-scores and rewrites
 * matches), and without this constraint every re-run would bill the pool
 * again. The insert is ON CONFLICT DO NOTHING against this constraint, so
 * concurrency and retries settle on one row rather than racing.
 *
 * GRADE IS COPIED, NOT JOINED. The same-grade warning has to keep working
 * after a school advances a student's year, which rewrites the grade on the
 * assessment and the member row. What was charged for is the grade AS IT WAS
 * WHEN CHARGED, so it is recorded here and never updated.
 */
export const licenseConsumptions = pgTable("license_consumptions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  /**
   * WHICH POOL PAID. 'organization' for a school pool, 'user' for a parent's
   * own pool. Two nullable owner columns rather than one polymorphic id, so
   * each keeps a real foreign key — the pattern organization_deletions uses.
   */
  poolOwnerType: text("pool_owner_type").notNull(),
  organizationId: varchar("organization_id").references(() => organizations.id),
  guardianUserId: varchar("guardian_user_id").references(() => users.id),

  /**
   * The student whose report was generated. NULL ONCE THAT STUDENT IS ERASED
   * (migration 043): the spend is the school's fact and stays, the pointer to
   * the person goes. It was NOT NULL until 2026-11-13, which made a student
   * with a charged report impossible to erase.
   */
  studentUserId: varchar("student_user_id").references(() => users.id),

  /**
   * The report that was paid for. Unique: a regenerated report is not a second
   * charge. NULL once the report is erased with its student; NULLs are
   * distinct, so the unique index is unaffected.
   */
  assessmentId: varchar("assessment_id").unique().references(() => assessments.id),

  /** The grade at the moment of charging — see the note above on why it is copied. */
  grade: text("grade"),

  /**
   * WHICH CURRENCY. 'paid' or 'reward'. Reward credits are earned by schools
   * contributing approved questions and spend exactly like paid licences;
   * they are spent FIRST so a contributing school sees the reward working.
   * Mirrors organization_members.license_source, which this supersedes as the
   * accounting record.
   */
  currency: text("currency").notNull(),

  consumedAt: timestamp("consumed_at").notNull().defaultNow(),
}, (table) => [
  index("license_consumptions_org_idx").on(table.organizationId),
  index("license_consumptions_guardian_idx").on(table.guardianUserId),
  // The same-grade repeat lookup, and the per-student history on the progression view.
  index("license_consumptions_student_idx").on(table.studentUserId, table.grade),

  // A row belongs to exactly one pool, and names the owner of the type it claims.
  check(
    "license_consumptions_pool_owner_check",
    sql`(${table.poolOwnerType} = 'organization' AND ${table.organizationId} IS NOT NULL AND ${table.guardianUserId} IS NULL)
     OR (${table.poolOwnerType} = 'user' AND ${table.guardianUserId} IS NOT NULL AND ${table.organizationId} IS NULL)`,
  ),
  // Same two literals as organization_members.license_source, deliberately kept
  // in step: storage.recomputeOrganizationLicenseUsage reads both.
  check(
    "license_consumptions_currency_check",
    sql`${table.currency} IN ('paid', 'reward')`,
  ),
]);

export const licenseConsumptionsRelations = relations(licenseConsumptions, ({ one }) => ({
  organization: one(organizations, {
    fields: [licenseConsumptions.organizationId],
    references: [organizations.id],
  }),
  guardian: one(users, {
    fields: [licenseConsumptions.guardianUserId],
    references: [users.id],
  }),
}));

export type LicenseConsumption = typeof licenseConsumptions.$inferSelect;

/**
 * WHERE A SCHOOL'S LICENCES CAME FROM. The other half of the ledger.
 *
 * license_consumptions records every licence SPENT. Nothing recorded where
 * they came from. A school's payment was three columns on the organization —
 * one date, one Stripe id, one amount — holding a single purchase for ever,
 * and the purchase path creates the organization and refuses a second one, so
 * a school could only ever buy once through Stripe. Every top-up after that is
 * a superadmin hand-edit that records a COUNT and no money at all.
 *
 * So "paid versus consumed" was unanswerable: the consumed side was exact and
 * the paid side was whatever the school first bought, with comps, top-ups and
 * reductions invisible. Per-country revenue did not exist in any form, and
 * Stripe cannot supply it — Stripe knows amounts and customers, not licences,
 * schools, countries or curricula, and reward credits never touch Stripe at
 * all because they are earned rather than bought.
 *
 * ONE ROW PER CHANGE TO ENTITLEMENT, whatever caused it. That makes the sum of
 * the deltas reconcilable against organizations.total_licenses, the same
 * discipline as deriving used_licenses from a count of consumption rows.
 *
 * ADDITIVE FOR NOW, DELIBERATELY. total_licenses stays the authoritative value
 * that licence enforcement reads. Deriving it from this ledger would mean
 * touching every licence check at once, which is not a change to bundle with
 * introducing the table. The reconciliation report is the bridge: it flags any
 * school whose deltas disagree with its total, which is what catches a code
 * path that changes entitlement without recording it — the
 * accepted-at-creation, visible-nowhere family.
 */
export const licenseGrants = pgTable("license_grants", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  organizationId: varchar("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),

  /**
   * WHY THE ENTITLEMENT CHANGED.
   *   purchase   — money changed hands through Stripe
   *   comp       — granted free by a superadmin (a pilot, a goodwill credit)
   *   adjustment — a correction by a superadmin, and the only kind that is
   *                routinely negative
   *   backfill   — written by migration 032 for entitlement that predates this
   *                table. Separate from 'purchase' on purpose: for most of
   *                these the money is unknown, and reporting them as purchases
   *                would invent revenue.
   */
  kind: text("kind").notNull(),

  /** Signed, so a reduction is a row rather than an edit to an earlier one. */
  licensesDelta: integer("licenses_delta").notNull(),

  /**
   * In MAJOR units, and the currency is stored rather than assumed. Stripe is
   * configured for USD today on a UAE platform; if that ever becomes AED, a
   * bare amount column would silently mix the two in one sum.
   */
  amountPaid: real("amount_paid"),
  currency: varchar("currency", { length: 3 }),

  /**
   * UNIQUE WHERE PRESENT, which is what makes this safe against a webhook
   * retry. Stripe redelivers, and without this a redelivery would grant the
   * licences a second time — the same reason the assessment id is unique on
   * the consumption ledger.
   */
  stripePaymentId: varchar("stripe_payment_id"),

  /** Null for anything Stripe did on its own; set for a superadmin act. */
  performedBy: varchar("performed_by").references(() => users.id),

  note: text("note"),

  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("license_grants_org_idx").on(table.organizationId),
  // Revenue over a period, and the reporting sort.
  index("license_grants_created_idx").on(table.createdAt),
  // Partial: many rows legitimately have no Stripe id, and a plain unique
  // index would allow only one of them.
  uniqueIndex("license_grants_stripe_payment_idx")
    .on(table.stripePaymentId)
    .where(sql`${table.stripePaymentId} IS NOT NULL`),

  check(
    "license_grants_kind_check",
    sql`${table.kind} IN ('purchase', 'comp', 'adjustment', 'backfill')`,
  ),
  // A purchase names its money; nothing else may claim any. A comp that
  // recorded an amount would appear in revenue having been given away.
  check(
    "license_grants_purchase_money_check",
    sql`(${table.kind} = 'purchase' AND ${table.amountPaid} IS NOT NULL AND ${table.currency} IS NOT NULL)
     OR (${table.kind} <> 'purchase' AND ${table.amountPaid} IS NULL AND ${table.currency} IS NULL)`,
  ),
]);

/**
 * WHICH STRIPE DELIVERIES HAVE BEEN HANDLED.
 *
 * Stripe retries a webhook until it gets a 2xx, and it may deliver the same
 * event more than once even on success. Before this table the only guard was
 * `paymentIntent.metadata.processed === "true"`, read off the EVENT PAYLOAD —
 * and an event payload carries the snapshot taken when the event was CREATED.
 * So on a real retry that flag is absent even though we stamped the
 * PaymentIntent on the first delivery, and the guard reads "not processed"
 * every time. What actually prevented a second grant was
 * grantIndividualPremium's already_premium no-op, which depends on isPremium
 * having been flipped — nothing at the delivery level, and nothing at all for
 * a path that does not set isPremium first.
 *
 * `event.id` is the only durable, delivery-level identity Stripe gives, and it
 * was being logged and thrown away. This table stores it and makes the UNIQUE
 * INDEX the arbiter: the handler INSERTs before doing any work, and a delivery
 * that loses that insert is a duplicate and does nothing. Two concurrent
 * retries cannot both win, which no amount of check-then-act in application
 * code can promise.
 *
 * NO PERSONAL DATA, deliberately. An event id, a type, and two timestamps. The
 * payload is not stored: it holds a buyer's email and a student's details, and
 * this table exists to deduplicate deliveries, not to archive them.
 *
 * STATUS, AND THE ONE CASE IT DOES NOT COVER. A claim is written before
 * processing and stamped `processed_at` after. If processing throws, the
 * handler DELETES its own claim and returns 500 so Stripe retries — keeping
 * the claim would skip the retry and lose a paid grant for ever, and an
 * unexplained licence count is recoverable from Stripe while a lost sale is
 * not. The case left open is a process that dies mid-handler: the claim
 * survives with `processed_at` NULL and the retry is skipped. That is
 * deliberately not solved with a lease or a timeout, both of which add a way
 * to double-grant; it is instead VISIBLE, because a claim with a null
 * `processed_at` is exactly the query that finds it, and
 * `GET /api/superadmin/payments/unreconciled` already lists succeeded
 * PaymentIntents that were never granted.
 */
export const stripeWebhookEvents = pgTable("stripe_webhook_events", {
  /**
   * Stripe's own event id (evt_...), and the primary key. Not a surrogate uuid:
   * the whole point is that the identity comes from Stripe, so there is nothing
   * to generate and nothing to get out of step.
   */
  eventId: varchar("event_id").primaryKey(),

  /** e.g. payment_intent.succeeded. Kept for reading the log, not for logic. */
  eventType: text("event_type").notNull(),

  /** When this delivery was claimed. */
  receivedAt: timestamp("received_at").notNull().defaultNow(),

  /**
   * When the handler finished successfully. NULL means claimed-but-unfinished:
   * either in flight right now, or a handler that died. See the note above —
   * this column is the query that finds the latter.
   */
  processedAt: timestamp("processed_at"),
}, (table) => [
  // Finding abandoned claims, and reading the delivery log in order.
  index("stripe_webhook_events_received_idx").on(table.receivedAt),
]);

export const licenseGrantsRelations = relations(licenseGrants, ({ one }) => ({
  organization: one(organizations, {
    fields: [licenseGrants.organizationId],
    references: [organizations.id],
  }),
  performer: one(users, {
    fields: [licenseGrants.performedBy],
    references: [users.id],
  }),
}));

export type LicenseGrant = typeof licenseGrants.$inferSelect;

/**
 * INVOICES — the sale a school actually makes, which is by bank transfer
 * against a purchase order, not by card on a web form.
 *
 * Until this existed that sale lived nowhere: a superadmin typed a licence
 * count and an amount into the grant route and the only trace was a ledger row
 * with a note. There was nothing to send the school, nothing to chase, and no
 * way to answer "what is outstanding".
 *
 * NOT A SECOND SOURCE OF ENTITLEMENT. Marking an invoice paid calls
 * `recordLicenseGrant` inside the same transaction, so `license_grants` stays
 * the one ledger that reconciliation reads. An invoice is the paper; the grant
 * is the fact.
 *
 * THE BILL-TO FIELDS ARE A SNAPSHOT, not a join. An invoice is a historical
 * document: if a school renames itself, or is deleted, the invoice it was
 * already sent must not quietly change. `organization_id` is therefore
 * nullable and SET NULL on delete — the invoice outlives the school, which is
 * what an accounting record is for.
 *
 * MONEY IN MINOR UNITS, like every other price in this codebase, with the
 * currency stored beside it. `shared/invoice.ts` holds the arithmetic and
 * takes its subtotal straight from `quotePrice`, so the figure on the document
 * cannot disagree with the one checkout would charge.
 *
 * VAT IS BUILT AND DORMANT: `vat_rate_bp` defaults to 0 and `supplier_trn` is
 * null, which makes every invoice a PROFORMA. Without a trade licence there is
 * no TRN, and a document headed "Tax Invoice" without one is a compliance
 * problem rather than a cosmetic one. The TRN is stored ON THE INVOICE rather
 * than read from a setting at display time, so adding one later does not
 * retitle every historical proforma.
 */
export const invoices = pgTable("invoices", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  /** FP-2026-0001. Unique, and the thing a finance department quotes back. */
  number: varchar("number").notNull().unique(),
  /** Kept as columns too, so next year's sequence is a MAX() rather than a parse. */
  year: integer("year").notNull(),
  sequence: integer("sequence").notNull(),

  organizationId: varchar("organization_id").references(() => organizations.id, { onDelete: "set null" }),

  // --- bill-to, snapshotted at issue ---
  billToName: varchar("bill_to_name").notNull(),
  billToEmail: varchar("bill_to_email"),
  billToAddress: text("bill_to_address"),

  // --- the sale ---
  studentCount: integer("student_count").notNull(),
  /** Per licence before the volume discount. */
  unitPriceMinor: integer("unit_price_minor").notNull(),
  /** Per licence after it — the line rate, kept so the document is readable. */
  perStudentMinor: integer("per_student_minor").notNull(),
  discountPercent: integer("discount_percent").notNull().default(0),
  subtotalMinor: integer("subtotal_minor").notNull(),
  /** Basis points: 500 = 5%. An integer, because 0.05 is not representable. */
  vatRateBp: integer("vat_rate_bp").notNull().default(0),
  vatMinor: integer("vat_minor").notNull().default(0),
  totalMinor: integer("total_minor").notNull(),
  currency: varchar("currency", { length: 3 }).notNull(),
  /** Null makes this a proforma. See the header. */
  supplierTrn: varchar("supplier_trn"),

  // --- lifecycle ---
  /** draft | issued | paid | cancelled. shared/invoice.ts owns the transitions. */
  status: varchar("status").notNull().default("draft"),
  issuedAt: timestamp("issued_at"),
  dueAt: timestamp("due_at"),
  paidAt: timestamp("paid_at"),
  /** The bank transfer reference — the only evidence this system holds of payment. */
  paymentReference: varchar("payment_reference"),
  /**
   * The ledger row this invoice produced when it was paid. SET NULL rather
   * than cascade: losing the grant must not silently un-bill a school.
   */
  licenseGrantId: varchar("license_grant_id").references(() => licenseGrants.id, { onDelete: "set null" }),

  notes: text("notes"),

  /**
   * WHEN THE INVOICE WAS EMAILED, and what happened to that mail.
   *
   * SEPARATE FROM `issued_at`, which is a different fact: an invoice can be
   * issued and handed over printed, or issued now and emailed later. Folding
   * them together would make "sent but never emailed" unrepresentable, and
   * that is the state a superadmin most needs to see.
   *
   * The delivery columns are the SAME four as `school_setup_tokens`, joined
   * the same way on the provider's message id and written by the same Resend
   * webhook under the same forward-only rule (shared/emailDelivery.ts). A
   * bounced invoice matters more than a bounced sign-in link: the school is
   * waiting for a bill that never arrived, and the chase looks like them
   * ignoring it.
   */
  emailSentAt: timestamp("email_sent_at"),
  emailSentCount: integer("email_sent_count").notNull().default(0),
  providerMessageId: varchar("provider_message_id"),
  /** null = UNKNOWN, never "failed". See shared/emailDelivery.ts. */
  deliveryStatus: varchar("delivery_status"),
  deliveryStatusAt: timestamp("delivery_status_at"),
  deliveryDetail: varchar("delivery_detail"),

  /**
   * The SCHOOL's own purchase-order reference (migration 039), supplied by
   * them and printed on the document so their finance system can match it.
   *
   * Deliberately NOT `paymentReference`, which is OUR record of THEIR bank
   * transfer and is written only when the invoice is marked paid — so it
   * cannot be on an invoice at the moment a school needs a reference in order
   * to pay it.
   */
  purchaseOrderRef: varchar("purchase_order_ref", { length: 100 }),

  /**
   * The superadmin who raised it. A blocking audit source (accountErasure.ts),
   * for the same reason `license_grants.performed_by` is one: these rows are
   * what revenue reconciles against, and losing one leaves a figure
   * unexplainable.
   */
  createdBy: varchar("created_by").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // One sequence per year, enforced rather than hoped for: a repeated invoice
  // number is the one defect a finance department cannot work around.
  unique("invoices_year_sequence_unique").on(table.year, table.sequence),
  index("invoices_organization_idx").on(table.organizationId),
  index("invoices_status_idx").on(table.status),
  // The Resend webhook's only lookup into this table, and the reason a
  // redelivered event cannot attach itself to two invoices.
  // Partial, matching migration 038 exactly: an invoice not yet emailed has a
  // null here. See the note on school_setup_tokens' copy of this index for why
  // it is declared in both places.
  uniqueIndex("invoices_provider_msg_idx")
    .on(table.providerMessageId)
    .where(sql`${table.providerMessageId} IS NOT NULL`),
  /**
   * THE SAME CHECKS AS MIGRATION 037, DECLARED HERE TOO — and the names match
   * that migration exactly, so db:push sees no drift.
   *
   * Not duplication for its own sake. `schema-push.mjs` builds the harness
   * from THESE definitions and marks every migration applied without running
   * it, so a constraint that lives only in the .sql exists in production and
   * NOT in the harness. That gap is invisible and it lies in the dangerous
   * direction: a suite passes against a table that accepts a row production
   * would refuse. It was found by mutation — removing the transition guard let
   * a DRAFT be marked paid, and `invoices_issued_has_date` should have refused
   * that row at the database and did not, because the harness table had no
   * such constraint.
   */
  check("invoices_status_valid", sql`${table.status} IN ('draft', 'issued', 'paid', 'cancelled')`),
  check("invoices_student_count_positive", sql`${table.studentCount} > 0`),
  check(
    "invoices_amounts_non_negative",
    sql`${table.unitPriceMinor} >= 0 AND ${table.perStudentMinor} >= 0 AND ${table.subtotalMinor} >= 0 AND ${table.vatMinor} >= 0 AND ${table.vatRateBp} >= 0`,
  ),
  // The arithmetic guarantee: a document whose total does not equal its own
  // line items cannot be written, by anyone, through any path.
  check("invoices_total_is_sum", sql`${table.totalMinor} = ${table.subtotalMinor} + ${table.vatMinor}`),
  check("invoices_paid_has_date", sql`${table.status} <> 'paid' OR ${table.paidAt} IS NOT NULL`),
  check(
    "invoices_issued_has_date",
    sql`${table.status} NOT IN ('issued', 'paid') OR ${table.issuedAt} IS NOT NULL`,
  ),
  // From migration 038, and declared here for the same reason as the five
  // above: a check that lives only in the .sql is live in production and
  // absent from the harness. Not merely tidy — the superadmin surface prints
  // "emailed N times" straight off this column.
  check("invoices_email_sent_count_non_negative", sql`${table.emailSentCount} >= 0`),
  // From migration 039, same reason again: a check in the .sql alone is
  // live in production and absent from the harness.
  check(
    "invoices_po_ref_length",
    sql`${table.purchaseOrderRef} IS NULL OR char_length(${table.purchaseOrderRef}) <= 100`,
  ),
]);

export const invoicesRelations = relations(invoices, ({ one }) => ({
  organization: one(organizations, {
    fields: [invoices.organizationId],
    references: [organizations.id],
  }),
  licenseGrant: one(licenseGrants, {
    fields: [invoices.licenseGrantId],
    references: [licenseGrants.id],
  }),
  creator: one(users, {
    fields: [invoices.createdBy],
    references: [users.id],
  }),
}));

export type Invoice = typeof invoices.$inferSelect;

// Countries with mission/vision data
export const countries = pgTable("countries", {
  id: varchar("id").primaryKey(),
  name: text("name").notNull(),
  nameAr: text("name_ar"),
  code: varchar("code", { length: 3 }).notNull().unique(),
  abbreviation: text("abbreviation"), // Short name for display (UAE, USA, UK) - null means use full name
  mission: text("mission").notNull(),
  missionAr: text("mission_ar"),
  vision: text("vision").notNull(),
  visionAr: text("vision_ar"),
  visionPlan: text("vision_plan"),
  visionPlanAr: text("vision_plan_ar"),
  prioritySectors: text("priority_sectors").array().notNull(),
  prioritySectorsAr: text("priority_sectors_ar").array(),
  nationalGoals: text("national_goals").array().notNull(),
  nationalGoalsAr: text("national_goals_ar").array(),
  targets: jsonb("targets"),
  flag: text("flag"),
  
  // Enhanced country configuration for multi-country support
  educationSystem: text("education_system"), // Description of the country's education system
  universitiesLink: text("universities_link"), // Link to accredited universities (e.g., CAA for UAE)
  universitiesLinkLabel: text("universities_link_label"), // Display label for the link
  curricula: text("curricula").array(), // Available curricula (e.g., ['National', 'CBSE', 'IB', 'American'])
  subjects: text("subjects").array(), // Subjects taught in schools (country-specific names)
  gradeLevels: text("grade_levels").array(), // Supported grade levels (e.g., ['8', '9', '10', '11', '12'])
  logoUrl: text("logo_url"), // Country logo for reports
  reportTheme: jsonb("report_theme"), // Custom colors/branding for reports
  isActive: boolean("is_active").notNull().default(true), // Whether country is available for assessments
  llmPopulated: boolean("llm_populated").notNull().default(false), // Whether data was auto-populated by LLM

  /**
   * WHAT A LICENCE COSTS HERE, in this country's own money.
   *
   * A UAE school was being charged in US dollars, which no UAE business
   * expects and which earns the buyer a foreign-transaction fee from their own
   * bank on top of the price.
   *
   * MINOR UNITS — fils, halalas, cents — as an integer. Money in a float does
   * not add up, and Stripe is charged in minor units anyway. How many minor
   * units make one unit depends on the currency, which is why the currency is
   * stored beside it and never assumed: 1000 is ten dirhams but ONE dinar.
   *
   * NOT A CONVERTED PRICE. Each is decided once and stored. A live exchange
   * rate in the payment path would buy nothing — the dirham and the riyal are
   * both pegged to the dollar — while adding a way for checkout to fail when
   * a rate service is down, and making two identical sales a month apart
   * record different amounts.
   *
   * NULLABLE, AND BOTH-OR-NEITHER. A country added before anyone sets its
   * price still has to be able to transact, so `countryPricing` in
   * shared/pricing.ts falls back to the dollar default and REPORTS that it
   * did. A price with no currency is meaningless and a currency with no price
   * has nothing to charge, so a half-configured country falls back whole
   * rather than charging 3700 cents for a 37 dirham licence.
   *
   * NO PRICE HISTORY HERE, deliberately: license_grants already records what
   * was actually paid on every purchase, so the past is in the ledger and this
   * column only ever answers "what does it cost now".
   */
  licensePriceMinor: integer("license_price_minor"),
  licenseCurrency: varchar("license_currency", { length: 3 }),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const countriesRelations = relations(countries, ({ many }) => ({
  assessments: many(assessments),
  jobMarketTrends: many(jobMarketTrends),
  prioritySectors: many(countryPrioritySectors),
  subjects: many(subjects),
}));

// Curriculum-scoped subjects for quiz questions
// Each curriculum can have its own set of subjects with different content
export const subjects = pgTable("subjects", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(), // Display name (e.g., "Mathematics")
  code: varchar("code", { length: 50 }).notNull(), // Slug/key (e.g., "mathematics")
  countryId: varchar("country_id").notNull().references(() => countries.id),
  curriculum: text("curriculum").notNull(), // e.g., 'MOE National', 'British', 'IB', 'American'
  description: text("description"), // Brief description of the subject
  aliases: text("aliases").array(), // Alternative names that map to this subject (e.g., ['Math', 'Maths'])
  displayOrder: integer("display_order").notNull().default(0), // Order in UI
  isActive: boolean("is_active").notNull().default(true), // Whether subject is available
  icon: text("icon"), // Lucide icon name for UI
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  uniqueIndex("subjects_curriculum_code_idx").on(table.countryId, table.curriculum, table.code),
  index("subjects_country_curriculum_idx").on(table.countryId, table.curriculum),
]);

export const subjectsRelations = relations(subjects, ({ one }) => ({
  country: one(countries, {
    fields: [subjects.countryId],
    references: [countries.id],
  }),
}));

// Insert/Select types for subjects
export const insertSubjectSchema = createInsertSchema(subjects).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertSubject = z.infer<typeof insertSubjectSchema>;
export type Subject = typeof subjects.$inferSelect;

// Future skills taxonomy (legacy - kept for backward compatibility)
// NOTE: WEF skills framework now uses wef_skills table for normalized WEF-specific data
export const skills = pgTable("skills", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull().unique(),
  category: text("category").notNull(),
  description: text("description"),
  relatedSubjects: text("related_subjects").array().notNull(),
  demandLevel: text("demand_level").notNull(),
  futureRelevance: integer("future_relevance").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// WEF (World Economic Forum) 16 Skills Framework
export const wefSkills = pgTable("wef_skills", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull().unique(),
  nameAr: text("name_ar"), // Arabic translation of the skill name
  competencyType: text("competency_type").notNull(), // 'foundational_literacy' or 'competency'
  category: text("category").notNull(), // 'Literacy', 'Numeracy', 'Critical Thinking', etc.
  description: text("description").notNull(),
  descriptionAr: text("description_ar"), // Arabic translation of the description
  displayOrder: integer("display_order").notNull(), // 1-16 for UI ordering
  assessmentApplicable: boolean("assessment_applicable").notNull().default(false), // true for competencies, false for literacies
  relatedSubjects: text("related_subjects").array(), // Links to subjects for literacy skills
  version: text("version").notNull().default("2025"), // WEF framework version
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  uniqueIndex("wef_skills_display_order_idx").on(table.displayOrder, table.version),
]);

export const wefSkillsRelations = relations(wefSkills, ({ many }) => ({
  careerAffinities: many(careerWefSkillAffinities),
  sectorMappings: many(countrySectorWefSkills),
}));

// Career-WEF Skill affinity scores
export const careerWefSkillAffinities = pgTable("career_wef_skill_affinities", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  careerId: varchar("career_id").notNull().references(() => careers.id),
  wefSkillId: varchar("wef_skill_id").notNull().references(() => wefSkills.id),
  affinityScore: integer("affinity_score").notNull(), // 0-100
  evidence: jsonb("evidence"), // Optional: O*NET mapping, expert judgment, etc.
  source: text("source"), // 'O*NET', 'WEF', 'Expert Panel', etc.
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  uniqueIndex("career_wef_skill_unique_idx").on(table.careerId, table.wefSkillId),
  index("career_wef_skill_career_idx").on(table.careerId),
  index("career_wef_skill_skill_idx").on(table.wefSkillId),
]);

export const careerWefSkillAffinitiesRelations = relations(careerWefSkillAffinities, ({ one }) => ({
  career: one(careers, {
    fields: [careerWefSkillAffinities.careerId],
    references: [careers.id],
  }),
  wefSkill: one(wefSkills, {
    fields: [careerWefSkillAffinities.wefSkillId],
    references: [wefSkills.id],
  }),
}));

// WEF Competency Assessment Results (for students)
export const wefCompetencyResults = pgTable("wef_competency_results", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  assessmentId: varchar("assessment_id").unique().notNull().references(() => assessments.id),
  userId: varchar("user_id").references(() => users.id), // Nullable for guest assessments
  isGuest: boolean("is_guest").notNull().default(false),
  guestSessionId: varchar("guest_session_id"),
  
  // Version tracking
  version: text("version").notNull().default("2025"),
  
  // Assessment data
  rawResponses: jsonb("raw_responses").notNull(), // { "critical_thinking_1": 4, "creativity_2": 5, ... }
  normalizedScores: jsonb("normalized_scores").notNull(), // { critical_thinking: 85, creativity: 92, ... } (0-100)
  topCompetencies: text("top_competencies").array().notNull(), // ["creativity", "critical_thinking", "collaboration"]
  
  // Quality metrics
  completionSeconds: integer("completion_seconds"),
  lowVariance: boolean("low_variance").notNull().default(false),
  rushedCompletion: boolean("rushed_completion").notNull().default(false),
  
  submittedAt: timestamp("submitted_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("wef_competency_user_submitted_idx").on(table.userId, table.submittedAt),
]);

export const wefCompetencyResultsRelations = relations(wefCompetencyResults, ({ one }) => ({
  assessment: one(assessments, {
    fields: [wefCompetencyResults.assessmentId],
    references: [assessments.id],
  }),
  user: one(users, {
    fields: [wefCompetencyResults.userId],
    references: [users.id],
  }),
}));

// Country Priority Sectors (normalizing countries.prioritySectors array)
export const countryPrioritySectors = pgTable("country_priority_sectors", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  countryId: varchar("country_id").notNull().references(() => countries.id),
  name: text("name").notNull(),
  displayOrder: integer("display_order").notNull(),
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  uniqueIndex("country_sector_unique_idx").on(table.countryId, table.name),
  index("country_sector_country_idx").on(table.countryId),
]);

export const countryPrioritySectorsRelations = relations(countryPrioritySectors, ({ one, many }) => ({
  country: one(countries, {
    fields: [countryPrioritySectors.countryId],
    references: [countries.id],
  }),
  wefSkillMappings: many(countrySectorWefSkills),
  categoryMappings: many(countrySectorCategories),
}));

// Junction: Country Sectors ↔ WEF Skills
export const countrySectorWefSkills = pgTable("country_sector_wef_skills", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sectorId: varchar("sector_id").notNull().references(() => countryPrioritySectors.id),
  wefSkillId: varchar("wef_skill_id").notNull().references(() => wefSkills.id),
  importance: integer("importance").notNull(), // 0-100: how critical this skill is for this sector
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  uniqueIndex("sector_wef_skill_unique_idx").on(table.sectorId, table.wefSkillId),
  index("sector_wef_skill_sector_idx").on(table.sectorId),
  index("sector_wef_skill_skill_idx").on(table.wefSkillId),
]);

export const countrySectorWefSkillsRelations = relations(countrySectorWefSkills, ({ one }) => ({
  sector: one(countryPrioritySectors, {
    fields: [countrySectorWefSkills.sectorId],
    references: [countryPrioritySectors.id],
  }),
  wefSkill: one(wefSkills, {
    fields: [countrySectorWefSkills.wefSkillId],
    references: [wefSkills.id],
  }),
}));

// Junction: Country Sectors <-> Career categories (and per-career overrides)
//
// Drives the VISION-ALIGNMENT component. Replaces the old substring match of
// career.category against countries.prioritySectors, which produced a
// near-constant score for most of the catalog and false rationales
// ("biotechnology".includes("technology")).
//
// A row is EITHER a category rule (career_category set, career_id NULL) or a
// per-career override (career_id set, career_category NULL) - enforced by the
// check constraint below.
//
// OVERRIDE-EXCLUSIVE: if a career has ANY override row, those rows are the ONLY
// candidates considered for that career; category rules for other sectors must
// not contribute. See calculateVisionScore in server/services/matching.ts.
//
// Postgres NULL trap: a single unique index on
// (sector_id, career_category, career_id) would NOT work - Postgres treats NULLs
// as distinct, so duplicate rows would slip through silently. Two PARTIAL unique
// indexes are used instead, and upserts must use the matching conflict target
// (including its WHERE predicate).
export const countrySectorCategories = pgTable("country_sector_categories", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  sectorId: varchar("sector_id").notNull().references(() => countryPrioritySectors.id),
  careerCategory: text("career_category"), // NULL for per-career override rows
  careerId: varchar("career_id").references(() => careers.id), // NULL for category rules
  relevance: integer("relevance").notNull(), // 0-100: how central this sector is to the career
  notes: text("notes"), // Provenance / rationale for the mapping
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // Category rules: one relevance per (sector, category).
  uniqueIndex("sector_category_rule_unique_idx")
    .on(table.sectorId, table.careerCategory)
    .where(sql`${table.careerId} IS NULL`),
  // Per-career overrides: one relevance per (sector, career).
  uniqueIndex("sector_category_override_unique_idx")
    .on(table.sectorId, table.careerId)
    .where(sql`${table.careerId} IS NOT NULL`),
  index("sector_category_sector_idx").on(table.sectorId),
  index("sector_category_category_idx").on(table.careerCategory),
  index("sector_category_career_idx").on(table.careerId),
  // Exactly one of career_category / career_id must be set.
  check(
    "sector_category_shape_check",
    sql`(${table.careerCategory} IS NOT NULL) <> (${table.careerId} IS NOT NULL)`,
  ),
  check(
    "sector_category_relevance_range_check",
    sql`${table.relevance} >= 0 AND ${table.relevance} <= 100`,
  ),
]);

export const countrySectorCategoriesRelations = relations(countrySectorCategories, ({ one }) => ({
  sector: one(countryPrioritySectors, {
    fields: [countrySectorCategories.sectorId],
    references: [countryPrioritySectors.id],
  }),
  career: one(careers, {
    fields: [countrySectorCategories.careerId],
    references: [careers.id],
  }),
}));

// Careers/job roles
export const careers = pgTable("careers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  description: text("description").notNull(),
  titleAr: text("title_ar"), // Arabic translation of title
  descriptionAr: text("description_ar"), // Arabic translation of description
  requiredSkillsAr: text("required_skills_ar").array(), // Arabic translation of required skills
  educationLevelAr: text("education_level_ar"), // Arabic translation of education level
  requiredSkills: text("required_skills").array().notNull(),
  relatedSubjects: text("related_subjects").array().notNull(),
  category: text("category").notNull(),
  educationLevel: text("education_level").notNull(),
  averageSalary: text("average_salary"),

  /**
   * DEPRECATED as an authored field. Still notNull and still what older clients
   * read, but it is now DERIVED: the only writer is
   * growthOutlookFor(onetGrowthBand) in shared/growthBands.ts. Do not author it,
   * do not let the superadmin UI or an LLM set it directly.
   * SCHEDULED FOR REMOVAL, and nothing but this comment records that. The plan
   * item that scheduled it (docs/future-readiness-plan.md A7) was never committed
   * and no longer exists, so this sentence is now the whole of the commitment:
   * once no reader is left that needs the prose string, drop the column.
   */
  growthOutlook: text("growth_outlook").notNull(),

  /**
   * O*NET "Projected growth (2024-2034)" band for this occupation, keyed on
   * onetCode. THE source of truth for growth display.
   *   'much_faster' | 'faster' | 'average' | 'slower' | 'decline'
   *   | 'not_applicable'  (no meaningful O*NET projection — currently only
   *                        Entrepreneur; requires a written rationale)
   * See shared/growthBands.ts. Refreshed by server/migrations/career-growth-bands.ts,
   * never hand-edited.
   */
  onetGrowthBand: text("onet_growth_band").notNull().default("average"),

  /** Provenance for onetGrowthBand, so the value is auditable, not folklore. */
  onetGrowthSource: jsonb("onet_growth_source"),
  //   { onetCode, bandVerbatim, fetchedAt, projectionVintage: "2024-2034" }

  /**
   * FUTURE-READINESS GATE. Occupation-level and country-independent — the same
   * class of property as valuesProfile and the WEF skill affinities, NOT the
   * country-scoped class of jobMarketTrends. A new country's careers inherit it
   * through onetCode and the WEF role mapping; there is no per-country readiness.
   *
   *   'growing' | 'stable' | 'watch' | 'declining'
   *
   * ONLY 'declining' gates (matching.ts step 3d). It requires BOTH the WEF
   * Future of Jobs 2025 fastest-declining list AND the O*NET 'decline' band —
   * see server/services/futureReadiness.ts. 'watch' means our two sources
   * disagree: a human-review state, never a gate.
   *
   * Default 'stable': a career with no evidence either way is always KEPT.
   */
  futureReadiness: text("future_readiness").notNull().default("stable"),

  /** Evidence behind futureReadiness, so an adult can answer "why was this
   *  career withheld from my student?" without reading code. */
  futureReadinessSource: jsonb("future_readiness_source"),
  //   { rule, why, wefRole, wefRank, wefVerdict, wefEdition,
  //     onetBand, onetBandVia, mappingConfidence, derivedAt }

  icon: text("icon"),
  
  // Country-specific careers (null = global/available everywhere)
  countryId: varchar("country_id").references(() => countries.id),
  
  // CVQ (Personal Values) integration - O*NET derived
  valuesProfile: jsonb("values_profile"), // { achievement: 80, honesty: 90, kindness: 75, ... }
  onetCode: varchar("onet_code", { length: 15 }), // O*NET-SOC code (e.g., "17-2199.11")
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("careers_onet_code_idx").on(table.onetCode),
  /**
   * ONE CAREER PER TITLE. Created by migration 023, which carries the full
   * account of what rests on it.
   *
   * Load-bearing for FOUR migrations that match careers by title with an
   * unordered `WHERE title = ? LIMIT 1` (career-arabic-content:559,
   * career-related-subjects:61, career-values-profiles:436,
   * career-growth-bands:505) and for the match-sort tie-break in
   * matching.ts (compareMatches), which orders equal-scoring careers by title
   * and is a TOTAL order only while titles are distinct.
   *
   * Drop this index and none of the five fails. Each quietly starts choosing
   * between rows by heap order, and the four migrations need not choose the
   * same one.
   *
   * EXACT-MATCH ONLY: "Data Scientist" and "Data scientist " both satisfy this
   * and both still break the four. See FOLLOWUP.
   */
  uniqueIndex("careers_title_unique_idx").on(table.title),
  index("careers_country_id_idx").on(table.countryId),
  index("careers_future_readiness_idx").on(table.futureReadiness),
]);

export const careersRelations = relations(careers, ({ one, many }) => ({
  country: one(countries, {
    fields: [careers.countryId],
    references: [countries.id],
  }),
  jobMarketTrends: many(jobMarketTrends),
  wefSkillAffinities: many(careerWefSkillAffinities),
}));

// Job market trends by country
export const jobMarketTrends = pgTable("job_market_trends", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  countryId: varchar("country_id").notNull().references(() => countries.id),
  careerId: varchar("career_id").notNull().references(() => careers.id),
  demandScore: real("demand_score").notNull(),
  growthRate: real("growth_rate").notNull(),
  averageSalaryLocal: text("average_salary_local"),
  openings: integer("openings"),
  nationalPriorityAlignment: real("national_priority_alignment").notNull(),
  year: integer("year").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export const jobMarketTrendsRelations = relations(jobMarketTrends, ({ one }) => ({
  country: one(countries, {
    fields: [jobMarketTrends.countryId],
    references: [countries.id],
  }),
  career: one(careers, {
    fields: [jobMarketTrends.careerId],
    references: [careers.id],
  }),
}));

// Student assessments
export const assessments = pgTable("assessments", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  userId: varchar("user_id").references(() => users.id),
  isGuest: boolean("is_guest").notNull().default(false),
  guestSessionId: varchar("guest_session_id"),
  
  // Demographics
  name: text("name"),
  age: integer("age"),
  grade: text("grade"),
  gender: text("gender"),
  countryId: varchar("country_id").references(() => countries.id),
  curriculum: text("curriculum"), // Selected curriculum for this assessment (e.g., 'MOE National', 'CBSE', 'IB')
  
  // Assessment data
  assessmentType: text("assessment_type").notNull().default("basic"), // 'basic' or 'premium'
  favoriteSubjects: text("favorite_subjects").array().notNull(),
  prioritySubjects: text("priority_subjects").array(), // Up to 3 subjects marked as priority (get more quiz questions)
  interests: text("interests").array().notNull(),
  personalityTraits: jsonb("personality_traits"),
  careerAspirations: text("career_aspirations").array(),
  strengths: text("strengths").array(),
  workPreferences: jsonb("work_preferences"),
  
  // RIASEC Holland Code scores (premium only)
  riasecScores: jsonb("riasec_scores"), // { R, I, A, S, E, C, top3, ranking }
  
  // CVQ (Personal Values) scores (premium only)
  cvqScores: jsonb("cvq_scores"), // { achievement: 80, honesty: 90, ..., top3: ["honesty", "achievement", "kindness"] }
  
  // Quiz results
  quizScore: jsonb("quiz_score"),
  subjectCompetencies: jsonb("subject_competencies"),
  
  // Completion tracking
  currentStep: integer("current_step").notNull().default(1),
  isCompleted: boolean("is_completed").notNull().default(false),
  completedAt: timestamp("completed_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("assessments_user_id_idx").on(table.userId),
  index("assessments_country_id_idx").on(table.countryId),
  index("assessments_completed_idx").on(table.isCompleted),
]);

export const assessmentsRelations = relations(assessments, ({ one, many }) => ({
  user: one(users, {
    fields: [assessments.userId],
    references: [users.id],
  }),
  country: one(countries, {
    fields: [assessments.countryId],
    references: [countries.id],
  }),
  recommendations: many(recommendations),
  assessmentQuizzes: many(assessmentQuizzes),
}));

// Career recommendations generated for students
export const recommendations = pgTable("recommendations", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  assessmentId: varchar("assessment_id").notNull().references(() => assessments.id),
  careerId: varchar("career_id").notNull().references(() => careers.id),
  
  // Matching scores
  overallMatchScore: real("overall_match_score").notNull(),
  subjectMatchScore: real("subject_match_score").notNull(),
  interestMatchScore: real("interest_match_score").notNull(),
  countryVisionAlignment: real("country_vision_alignment").notNull(),
  futureMarketDemand: real("future_market_demand").notNull(),
  componentBreakdown: jsonb("component_breakdown"), // [{key, displayName, score, weight}] per-career, tier-aware. Nullable: legacy rows have none.

  /**
   * WHICH SCORING REGIME PRODUCED THIS ROW.
   *   { algorithm: number, configHash: string, tier: string, scoredAt: string }
   *
   * Two identifiers, because a score has two independent inputs that change by
   * different mechanisms:
   *   `configHash`  — component keys + weights, admin-editable at runtime.
   *                   Computed automatically (generateConfigVersion), so it can
   *                   never be forgotten.
   *   `algorithm`   — the calculator CODE: denominators, floors, normalizers.
   *                   A monotonic integer, bumped by hand, because no automatic
   *                   scheme works. Hashing the source would bump on a comment.
   *
   * Both are needed, and the counterexample is in this repo's own history:
   * 221d496 (2026-08-31, "Piece D") changed a DENOMINATOR inside
   * calculateSubjectsScore. Every component key and weight was identical before
   * and after, so configHash alone would have certified two different scoring
   * regimes as the same version. SCORING_ALGORITHM_VERSION in
   * server/services/matching.ts is what moves for a change like that, and
   * server/services/scoringProvenance.test.ts is what makes forgetting it fail.
   *
   * NULL MEANS UNKNOWN, and is never backfilled: scored before provenance was
   * recorded. Such a row may predate 221d496, so its subject_match_score is not
   * necessarily reproducible from today's code and the same answers. The only
   * evidence available for a NULL row is recommendations.created_at; date it
   * against the cutovers rather than assuming a value.
   *   2026-08-31  221d496  career tags normalized; subjects denominator re-based
   *   2026-09-08  this column added
   * Same nullable-legacy convention as componentBreakdown above.
   */
  scoringProvenance: jsonb("scoring_provenance"),

  // Recommendation details
  reasoning: text("reasoning").notNull(),
  actionSteps: text("action_steps").array().notNull(),
  requiredEducation: text("required_education").notNull(),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("recommendations_assessment_id_idx").on(table.assessmentId),
  index("recommendations_career_id_idx").on(table.careerId),
]);

/**
 * HOW A STORED REPORT COMPARES TO TODAY'S SCORING REGIME.
 *
 * Computed by storage.getScoringEstateCounts, surfaced on the superadmin scoring
 * tab. Shared so the server's CASE branches and the client's labels cannot drift
 * apart. The order here is the order the card renders and is deliberate: it runs
 * from "nothing to report" to "least is known".
 *
 * The two halves are NOT equally trustworthy, and the UI must not present them
 * as though they are:
 *
 *   TRUSTWORTHY. `algorithmDrifted` and `unknown` are exact.
 *     SCORING_ALGORITHM_VERSION is an integer compared to an integer, and
 *     `unknown` is a NULL test — no encoding sits in front of either.
 *
 *   ONE-DIRECTIONAL. `current` and `configDrifted` split on configHash, which is
 *     a 12-byte truncation (see generateConfigVersion in
 *     server/services/matching.ts). The encoding is deterministic, so an
 *     identical config ALWAYS produces an identical hash — a false
 *     `configDrifted` is therefore impossible. The error runs one way only:
 *     genuinely different configs can share the truncated prefix and be counted
 *     `current`. So `current` means NO DRIFT DETECTED, never "reproducible", and
 *     `configDrifted` is a floor, not a total.
 *
 * `noCurrentRegime` is not drift. provenance.tier is free text
 * (assessments.assessment_type) while the comparison set comes from
 * scoring_tiers, so a row naming 'free', 'unknown' or a since-deleted tier has
 * nothing to compare against. Rendering it as drift would be a false positive of
 * exactly the kind this card exists to avoid.
 */
export const SCORING_ESTATE_STATES = [
  "current",
  "configDrifted",
  "algorithmDrifted",
  "noCurrentRegime",
  "unknown",
] as const;

export type ScoringEstateState = (typeof SCORING_ESTATE_STATES)[number];

export const recommendationsRelations = relations(recommendations, ({ one }) => ({
  assessment: one(assessments, {
    fields: [recommendations.assessmentId],
    references: [assessments.id],
  }),
  career: one(careers, {
    fields: [recommendations.careerId],
    references: [careers.id],
  }),
}));

// Quiz questions bank
export const quizQuestions = pgTable("quiz_questions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  question: text("question").notNull(),
  questionType: text("question_type").notNull(), // multiple_choice
  options: jsonb("options"), // Array of answer options for multiple choice
  correctAnswer: text("correct_answer").notNull(), // Correct answer
  explanation: text("explanation"), // Explanation of correct answer
  questionAr: text("question_ar"), // Arabic translation of question
  optionsAr: jsonb("options_ar"), // Arabic translations of answer options
  explanationAr: text("explanation_ar"), // Arabic explanation
  
  // Subject-based metadata
  subject: text("subject").notNull(), // Mathematics, Science, English, Arabic, Social Studies, Computer Science
  gradeBand: text("grade_band"), // 8-9 or 10-12 (DEPRECATED - kept for legacy compatibility only, nullable)
  grade: integer("grade").notNull(), // Individual grade level (8, 9, 10, 11, 12) - primary field for targeting
  countryId: varchar("country_id").references(() => countries.id), // NULL = global questions, or country-specific
  curriculum: text("curriculum"), // Curriculum type (e.g., 'National', 'CBSE', 'IB', 'American') - null = applies to all
  topic: text("topic").notNull(), // Specific curriculum topic (e.g., "Algebra", "Photosynthesis")
  difficulty: text("difficulty").notNull(), // easy, medium, hard
  cognitiveLevel: text("cognitive_level").notNull(), // knowledge, comprehension, application, analysis
  
  // Source tracking
  sourceType: text("source_type").notNull().default("system"), // 'system', 'llm', 'school_contribution'
  contributedByOrgId: varchar("contributed_by_org_id").references(() => organizations.id), // Which school contributed this question
  contributionSubmissionId: varchar("contribution_submission_id"), // Link to the submission batch
  
  // LLM generation tracking
  isLlmGenerated: boolean("is_llm_generated").notNull().default(false), // Whether question was generated by LLM
  llmModel: text("llm_model"), // Which LLM model generated it (e.g., 'gpt-4o')
  
  // Academic year tracking (Sep-Jun cycle: e.g., "2025-2026" for Sep 2025 - Jun 2026)
  academicYear: text("academic_year"), // Format: "YYYY-YYYY" (e.g., "2025-2026")
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("quiz_questions_country_grade_idx").on(table.countryId, table.grade),
  index("quiz_questions_curriculum_idx").on(table.curriculum),
  index("quiz_questions_source_type_idx").on(table.sourceType),
  index("quiz_questions_contributed_by_idx").on(table.contributedByOrgId),
  index("quiz_questions_academic_year_idx").on(table.academicYear),
]);

export const quizQuestionsRelations = relations(quizQuestions, ({ many, one }) => ({
  responses: many(quizResponses),
  country: one(countries, {
    fields: [quizQuestions.countryId],
    references: [countries.id],
  }),
}));

// Assessment quiz attempts
export const assessmentQuizzes = pgTable("assessment_quizzes", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  assessmentId: varchar("assessment_id").notNull().references(() => assessments.id),
  
  // Subject-based scoring results
  totalScore: real("total_score").notNull().default(0),
  subjectScores: jsonb("subject_scores"), // { "Mathematics": 85, "Science": 72, "English": 90 }
  
  // Quiz metadata
  questionsCount: integer("questions_count").notNull().default(12),
  completedAt: timestamp("completed_at"),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  /**
   * ONE QUIZ PER ASSESSMENT. Created by migration 019, which carries the full
   * account of what went wrong without it.
   *
   * This index is load-bearing for reads, not only for writes.
   * getAssessmentQuizByAssessmentId (storage.ts:1264-1270) selects by
   * assessment_id with no ORDER BY and takes the first row; that is safe
   * BECAUSE at most one row can exist. POST /quiz/generate's duplicate guard
   * (quiz.routes.ts:197) is likewise a check-then-act that only holds because
   * this constraint sits underneath it — two concurrent generates used to both
   * pass the check and both insert, after which submit and matching could read
   * different rows and disagree about whether the student finished the quiz.
   *
   * Drop this index and both of those quietly become wrong again. Neither would
   * fail; they would return an arbitrary quiz.
   */
  uniqueIndex("assessment_quizzes_assessment_id_unique_idx").on(table.assessmentId),
]);

export const assessmentQuizzesRelations = relations(assessmentQuizzes, ({ one, many }) => ({
  assessment: one(assessments, {
    fields: [assessmentQuizzes.assessmentId],
    references: [assessments.id],
  }),
  responses: many(quizResponses),
}));

// Individual quiz responses
export const quizResponses = pgTable("quiz_responses", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  assessmentQuizId: varchar("assessment_quiz_id").notNull().references(() => assessmentQuizzes.id),
  questionId: varchar("question_id").notNull().references(() => quizQuestions.id),
  
  answer: text("answer").notNull(),
  isCorrect: boolean("is_correct"),
  score: real("score").notNull().default(0),
  
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("quiz_responses_assessment_quiz_id_idx").on(table.assessmentQuizId),
  index("quiz_responses_question_id_idx").on(table.questionId),
]);

export const quizResponsesRelations = relations(quizResponses, ({ one }) => ({
  assessmentQuiz: one(assessmentQuizzes, {
    fields: [quizResponses.assessmentQuizId],
    references: [assessmentQuizzes.id],
  }),
  question: one(quizQuestions, {
    fields: [quizResponses.questionId],
    references: [quizQuestions.id],
  }),
}));

// CVQ (Children's Values Questionnaire) - Active value domains.
// Single source of truth for the report display. Must stay in sync with the
// domains seeded in server/cvq-seed.ts (CVQ_SEED_DATA).
export const CVQ_DOMAINS = ['achievement', 'benevolence', 'self_direction', 'security', 'power'] as const;
export type CvqDomain = (typeof CVQ_DOMAINS)[number];

// CVQ (Children's Values Questionnaire) - Question Items
export const cvqItems = pgTable("cvq_items", {
  id: varchar("id").primaryKey(), // CVQ-A1, CVQ-H1, etc.
  domain: text("domain").notNull(), // achievement, honesty, kindness, respect, responsibility, peacefulness, environment
  text: text("text").notNull(), // Question text
  textAr: text("text_ar"), // Arabic translation of question text
  isReverseScored: boolean("is_reverse_scored").notNull().default(false),
  position: integer("position").notNull(), // 1-3 within domain
  version: text("version").notNull().default("1.0.0"),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("cvq_items_version_active_idx").on(table.version, table.isActive),
  // Unique constraint to prevent duplicate items per domain/position/version
  uniqueIndex("cvq_items_unique_idx").on(table.domain, table.position, table.version),
]);

// CVQ Results - User responses and computed scores
export const cvqResults = pgTable("cvq_results", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  assessmentId: varchar("assessment_id").unique().references(() => assessments.id), // Unique: one canonical result per assessment
  userId: varchar("user_id").notNull().references(() => users.id),
  
  // Version tracking
  attemptVersion: text("attempt_version").notNull().default("1.0.0"),
  
  // Scoring data
  rawScores: jsonb("raw_scores").notNull(), // { achievement: 12, honesty: 15, ... } (3-15 range)
  normalizedScores: jsonb("normalized_scores").notNull(), // { achievement: 80, honesty: 100, ... } (0-100)
  topValues: text("top_values").array().notNull(), // ["honesty", "achievement", "kindness"]
  
  // Response data
  itemResponses: jsonb("item_responses").notNull(), // { "CVQ-A1": 5, "CVQ-H1": 4, ... }
  
  // Quality metrics
  completionSeconds: integer("completion_seconds"),
  avgResponseVariance: real("avg_response_variance"),
  lowVariance: boolean("low_variance").notNull().default(false), // 80%+ same response
  rushedCompletion: boolean("rushed_completion").notNull().default(false), // < 2.5s per item
  incomplete: boolean("incomplete").notNull().default(false), // Missing responses
  
  submittedAt: timestamp("submitted_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("cvq_results_user_submitted_idx").on(table.userId, table.submittedAt),
]);

export const cvqResultsRelations = relations(cvqResults, ({ one }) => ({
  assessment: one(assessments, {
    fields: [cvqResults.assessmentId],
    references: [assessments.id],
  }),
  user: one(users, {
    fields: [cvqResults.userId],
    references: [users.id],
  }),
}));

// Dynamic assessment components configuration (for super admin)
export const assessmentComponents = pgTable("assessment_components", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  name: text("name").notNull(), // "Subject Match", "Interest Match", etc.
  key: text("key").notNull().unique(), // "subjects", "interests", "vision", "riasec", "cvq"
  description: text("description"), // Explanation of what this component measures
  weight: real("weight").notNull().default(0), // Percentage weight (0-100)
  isActive: boolean("is_active").notNull().default(true),
  requiresPremium: boolean("requires_premium").notNull().default(false), // true for RIASEC & CVQ
  displayOrder: integer("display_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const assessmentComponentsRelations = relations(assessmentComponents, ({ many }) => ({
  careerAffinities: many(careerComponentAffinities),
}));

// Career affinity scores for each component (replaces hardcoded affinity functions)
export const careerComponentAffinities = pgTable("career_component_affinities", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  careerId: varchar("career_id").notNull().references(() => careers.id),
  componentId: varchar("component_id").notNull().references(() => assessmentComponents.id),
  affinityData: jsonb("affinity_data").notNull(), // Flexible structure depending on component type
  // For RIASEC: { R: 45, I: 90, A: 40, S: 30, E: 35, C: 60 } — ALL SIX themes
  // live in this ONE row. There is no per-dimension row, so the natural key is
  // (career_id, component_id) and nothing finer.
  // For others: can be null or custom structure
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  // ONE affinity row per career per component. Added in migration
  // 010_career_component_affinities_unique.sql; before it this table had only a
  // primary key on `id`, and the seed's RIASEC loop — an unconditional INSERT
  // whose `catch` guarded a 23505 that could never fire — appended a duplicate
  // row per career on EVERY boot. Staging had grown to 358 rows for 68 careers.
  //
  // This is also the ON CONFLICT target for
  // storage.createOrUpdateCareerComponentAffinity(). Removing it silently
  // re-opens the duplication AND breaks that upsert at runtime.
  uniqueIndex("career_component_affinity_unique_idx").on(table.careerId, table.componentId),
  index("career_component_affinity_component_idx").on(table.componentId),
]);

export const careerComponentAffinitiesRelations = relations(careerComponentAffinities, ({ one }) => ({
  career: one(careers, {
    fields: [careerComponentAffinities.careerId],
    references: [careers.id],
  }),
  component: one(assessmentComponents, {
    fields: [careerComponentAffinities.componentId],
    references: [assessmentComponents.id],
  }),
}));

// Type exports
export type User = typeof users.$inferSelect;
export type UpsertUser = typeof users.$inferInsert;

export type Country = typeof countries.$inferSelect;
export type InsertCountry = typeof countries.$inferInsert;

export type Skill = typeof skills.$inferSelect;
export type InsertSkill = typeof skills.$inferInsert;

export type Career = typeof careers.$inferSelect;
export type InsertCareer = typeof careers.$inferInsert;

export type JobMarketTrend = typeof jobMarketTrends.$inferSelect;
export type InsertJobMarketTrend = typeof jobMarketTrends.$inferInsert;

export type Assessment = typeof assessments.$inferSelect;
export const insertAssessmentSchema = createInsertSchema(assessments).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
}).extend({
  riasecResponses: z.record(z.string(), z.number().min(1).max(5)).optional().refine(
    (data) => !data || Object.keys(data).length === 30,
    { message: "RIASEC assessment requires exactly 30 responses (5 per theme)" }
  ), // Transient field: question ID -> response (1-5)
  cvqResponses: z.record(z.string(), z.number().min(1).max(5)).optional(), // Transient field: CVQ item ID -> response (1-5)
});
export type InsertAssessment = z.infer<typeof insertAssessmentSchema>;

export type Recommendation = typeof recommendations.$inferSelect;
export type InsertRecommendation = typeof recommendations.$inferInsert;

/**
 * Shape of a recommendation as returned by GET /api/recommendations (enriched
 * beyond the stored DB row).
 *
 * `pdfLocked` is true for free-tier assessments and means exactly one thing:
 * GET /api/recommendations/pdf/:assessmentId will 403, so the client should
 * offer an upgrade instead of a download. It says nothing about the on-screen
 * report, every section of which is now readable for free.
 *
 * It is the last survivor of a broader `locked` flag that also meant "blur the
 * narrative sections" and, briefly, "fog the career-fact blocks". Neither of
 * those exists any more: free reasoning is formatted rather than withheld
 * (server/services/freeNarrative.ts), and the career-fact blocks are omitted
 * from the free render rather than blurred. Nothing on the report is hidden in
 * place, so no flag describes hiding — the client decides which BLOCKS to render
 * from the report's own assessmentType.
 */
export interface RecommendationResponse extends Recommendation {
  pdfLocked?: boolean;
}

export type QuizQuestion = typeof quizQuestions.$inferSelect;
export const insertQuizQuestionSchema = createInsertSchema(quizQuestions).omit({
  id: true,
  createdAt: true,
});
export type InsertQuizQuestion = z.infer<typeof insertQuizQuestionSchema>;

export type AssessmentQuiz = typeof assessmentQuizzes.$inferSelect;
export const insertAssessmentQuizSchema = createInsertSchema(assessmentQuizzes).omit({
  id: true,
  createdAt: true,
});
export type InsertAssessmentQuiz = z.infer<typeof insertAssessmentQuizSchema>;

export type QuizResponse = typeof quizResponses.$inferSelect;
export const insertQuizResponseSchema = createInsertSchema(quizResponses).omit({
  id: true,
  createdAt: true,
});
export type InsertQuizResponse = z.infer<typeof insertQuizResponseSchema>;

export type AssessmentComponent = typeof assessmentComponents.$inferSelect;
export const insertAssessmentComponentSchema = createInsertSchema(assessmentComponents).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertAssessmentComponent = z.infer<typeof insertAssessmentComponentSchema>;

export type CareerComponentAffinity = typeof careerComponentAffinities.$inferSelect;
export const insertCareerComponentAffinitySchema = createInsertSchema(careerComponentAffinities).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCareerComponentAffinity = z.infer<typeof insertCareerComponentAffinitySchema>;

export type Organization = typeof organizations.$inferSelect;
export const insertOrganizationSchema = createInsertSchema(organizations).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertOrganization = z.infer<typeof insertOrganizationSchema>;

export type OrganizationMember = typeof organizationMembers.$inferSelect;
export const insertOrganizationMemberSchema = createInsertSchema(organizationMembers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertOrganizationMember = z.infer<typeof insertOrganizationMemberSchema>;

/**
 * A member row that describes a STUDENT — the three demographic fields required.
 *
 * WHY THIS EXISTS SEPARATELY: the table-level check() on organizationMembers is
 * invisible to drizzle-zod, which derives optionality from per-column .notNull()
 * alone. insertOrganizationMemberSchema therefore still types studentName,
 * studentGender and grade as optional, and would compile a student insert that
 * omits them — the DB would reject it at runtime with a constraint violation and
 * no useful message. This schema is where that becomes a 400 instead.
 *
 * It is NOT the base schema with the fields tightened for everyone: admin rows
 * legitimately leave all three NULL, so the base stays permissive and the student
 * case gets its own type.
 *
 * `grade` is deliberately typed as a plain non-empty string here, not the
 * canonical-grade union: the write sites run toCanonicalGrade() from
 * shared/grade.ts, which is the single source of truth for grade format and
 * returns a useful 400 on a bad value. Duplicating that as an enum here would be
 * a second grade format waiting to drift from the first.
 *
 * There is no studentAge to require: the column was dropped in
 * server/migrations/017_drop_student_age.sql, superseded by dateOfBirth plus
 * derivation. See the check() on the table above.
 *
 * dateOfBirth is required here AND, since
 * server/migrations/016_require_student_date_of_birth.sql, by a role-scoped CHECK
 * on the table — but this schema required it first, and that ordering was the
 * point. The database could not require it initially: the existing student rows
 * had no date of birth and none was derivable, so a CHECK would have refused
 * every UPDATE to those rows until their schools filled them in. This schema
 * could require it immediately, because it only ever sees rows being CREATED. So
 * new students needed one from the start while the old rows were fixed at
 * leisure, and the CHECK followed once they were. It has: 016 landed with all
 * student rows carrying a DOB, and this layer is now the one that turns a missing
 * DOB into a readable 400 instead of a constraint violation.
 *
 * ENFORCED at storage.createUserWithCredentials, via studentDemographicsSchema
 * below, which is the sink all three student-create routes funnel through.
 */
export const insertStudentMemberSchema = insertOrganizationMemberSchema.extend({
  // required_error as well as the min(1) message: without it zod reports its
  // default "Required" for an ABSENT key, which is the common case here (the
  // admin form simply omits gender when the Select is left untouched). Both
  // paths must produce the same sentence, because it is shown to the admin.
  studentName: z
    .string({ error: "Student name is required" })
    .trim()
    .min(1, "Student name is required"),
  // Stored lowercase, one of two values (shared/gender.ts). A CSV cell
  // reading "Male" used to be stored as typed and then shown as "-".
  studentGender: z
    .string({ error: "Student gender is required" })
    .trim()
    .min(1, "Student gender is required")
    .refine((v) => normalizeGender(v) !== null, GENDER_MESSAGE)
    .transform((v) => normalizeGender(v) as string),
  grade: z
    .string({ error: "Grade is required" })
    .trim()
    .min(1, "Grade is required"),
  // Every message past the presence check comes FROM validateDateOfBirth rather
  // than being restated here, so the four write paths and the member PATCH all
  // describe the same rule in the same sentence. The PATCH gets them for free:
  // it derives its messages by parsing "" through this schema's shape
  // (admin.routes.ts requiredFieldMessage), which lands on the min(1) below.
  //
  // READS THE SERVER CLOCK, and that is a real trade worth naming. The band this
  // validates against ("is this a plausible age") is only meaningful relative to
  // a reference date, and validateDateOfBirth takes that date as a parameter
  // precisely so no caller can be vague about it. A schema has nowhere to put a
  // parameter, so this one picks "today, on the server" and hard-codes it. The
  // cost is that this single line is not unit-testable — the same input parses
  // differently on different days by design. It is accepted because the
  // alternative shapes are worse: a schema factory would break the two existing
  // call sites and the .shape[field] derivation above, and validating only the
  // reference-date-independent half (format, real calendar date) would let a
  // bulk import of 2001 birth dates through the one guard M2 and M3 have. The
  // logic being deferred to is exhaustively tested with an injected asOf in
  // shared/dateOfBirth.test.ts; only the choice of "today" is untested here.
  dateOfBirth: z
    .string({ error: "Date of birth is required" })
    .trim()
    .min(1, "Date of birth is required")
    .superRefine((value, ctx) => {
      // min(1) above has already reported an empty string. zod runs this refine
      // anyway, and without the guard "" collects a second issue — the admin is
      // told the field is required AND that "" is not a YYYY-MM-DD date, joined
      // into one sentence by the routes' ZodError flattening.
      if (value.length === 0) return;

      const result = validateDateOfBirth(value, toDateOnlyString(new Date()));
      if (!result.ok) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: result.message });
      }
    }),
});
export type InsertStudentMember = z.infer<typeof insertStudentMemberSchema>;

/**
 * The three fields a student row must carry, as an input guard.
 *
 * Applied at the top of storage.createUserWithCredentials, before any write, so
 * a rejection leaves nothing behind. The full insertStudentMemberSchema cannot
 * be used there: it requires userId, which does not exist until the users row
 * has been inserted — i.e. only inside the transaction, which is exactly the
 * window this guard exists to avoid entering.
 *
 * Adding dateOfBirth here is what makes a date of birth mandatory on ALL THREE
 * create paths at once, not just the one whose form collects it. M2 (bulk) and
 * M3 (CSV import) funnel through the same sink and send no DOB, so they begin
 * rejecting every create the moment this lands and stay broken until their own
 * inputs are wired. That is the intended order and not an oversight: the guard
 * goes in first so there is no window in which a student row can be created
 * without one, and the paths catch up behind it.
 */
export const studentDemographicsSchema = insertStudentMemberSchema.pick({
  studentName: true,
  studentGender: true,
  grade: true,
  dateOfBirth: true,
});
export type StudentDemographics = z.infer<typeof studentDemographicsSchema>;

// CVQ type exports
export type CvqItem = typeof cvqItems.$inferSelect;
export const insertCvqItemSchema = createInsertSchema(cvqItems).omit({
  id: true,
  createdAt: true,
});
export type InsertCvqItem = z.infer<typeof insertCvqItemSchema>;

export type CvqResult = typeof cvqResults.$inferSelect;
export const insertCvqResultSchema = createInsertSchema(cvqResults).omit({
  id: true,
  submittedAt: true,
  createdAt: true,
});
export type InsertCvqResult = z.infer<typeof insertCvqResultSchema>;

// WEF Skills Framework type exports
export type WefSkill = typeof wefSkills.$inferSelect;
export const insertWefSkillSchema = createInsertSchema(wefSkills).omit({
  id: true,
  createdAt: true,
});
export type InsertWefSkill = z.infer<typeof insertWefSkillSchema>;

export type CareerWefSkillAffinity = typeof careerWefSkillAffinities.$inferSelect;
export const insertCareerWefSkillAffinitySchema = createInsertSchema(careerWefSkillAffinities).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCareerWefSkillAffinity = z.infer<typeof insertCareerWefSkillAffinitySchema>;

export type WefCompetencyResult = typeof wefCompetencyResults.$inferSelect;
export const insertWefCompetencyResultSchema = createInsertSchema(wefCompetencyResults).omit({
  id: true,
  submittedAt: true,
  createdAt: true,
});
export type InsertWefCompetencyResult = z.infer<typeof insertWefCompetencyResultSchema>;

export type CountryPrioritySector = typeof countryPrioritySectors.$inferSelect;
export const insertCountryPrioritySectorSchema = createInsertSchema(countryPrioritySectors).omit({
  id: true,
  createdAt: true,
});
export type InsertCountryPrioritySector = z.infer<typeof insertCountryPrioritySectorSchema>;

export type CountrySectorWefSkill = typeof countrySectorWefSkills.$inferSelect;
export const insertCountrySectorWefSkillSchema = createInsertSchema(countrySectorWefSkills).omit({
  id: true,
  createdAt: true,
});
export type InsertCountrySectorWefSkill = z.infer<typeof insertCountrySectorWefSkillSchema>;

export type CountrySectorCategory = typeof countrySectorCategories.$inferSelect;
export const insertCountrySectorCategorySchema = createInsertSchema(countrySectorCategories).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertCountrySectorCategory = z.infer<typeof insertCountrySectorCategorySchema>;

// Files table for data import/export and file sharing
export const files = pgTable("files", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  
  // File metadata
  filename: text("filename").notNull(),
  originalFilename: text("original_filename").notNull(),
  mimeType: text("mime_type").notNull(),
  fileSize: integer("file_size").notNull(), // Size in bytes
  filePath: text("file_path").notNull(), // Server path to file
  
  // File categorization
  fileType: text("file_type").notNull(), // 'import_data', 'export_data', 'analytics_report', 'shared_document'
  category: text("category"), // Additional categorization (e.g., 'student_import', 'assessment_export', 'monthly_report')
  description: text("description"),
  
  // Ownership and association
  uploadedBy: varchar("uploaded_by").notNull().references(() => users.id),
  organizationId: varchar("organization_id").references(() => organizations.id), // Null for system-wide files
  
  // Access control
  isPublic: boolean("is_public").notNull().default(false),
  shareToken: varchar("share_token").unique(), // For secure sharing links
  shareTokenExpiry: timestamp("share_token_expiry"),
  downloadCount: integer("download_count").notNull().default(0),
  
  // Processing status (for imports)
  processingStatus: text("processing_status").notNull().default("pending"), // 'pending', 'processing', 'completed', 'failed'
  processingError: text("processing_error"),
  processedRecords: integer("processed_records").default(0),
  failedRecords: integer("failed_records").default(0),
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("idx_files_uploaded_by").on(table.uploadedBy),
  index("idx_files_organization").on(table.organizationId),
  index("idx_files_type").on(table.fileType),
  index("idx_files_share_token").on(table.shareToken),
]);

export const filesRelations = relations(files, ({ one }) => ({
  uploader: one(users, {
    fields: [files.uploadedBy],
    references: [users.id],
  }),
  organization: one(organizations, {
    fields: [files.organizationId],
    references: [organizations.id],
  }),
}));

export type File = typeof files.$inferSelect;
export const insertFileSchema = createInsertSchema(files).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  downloadCount: true,
  processingStatus: true,
  processedRecords: true,
  failedRecords: true,
});
export type InsertFile = z.infer<typeof insertFileSchema>;

// Organization Events (Audit Trail for License Changes, Admin Actions)
export const organizationEvents = pgTable("organization_events", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: varchar("organization_id").notNull().references(() => organizations.id),
  
  // Event metadata
  eventType: text("event_type").notNull(), // 'license_added', 'license_removed', 'unlimited_enabled', 'unlimited_disabled', 'admin_added', 'admin_removed', 'admin_promoted', 'student_created', 'student_deleted', 'password_reset'
  eventDescription: text("event_description").notNull(),
  
  // Actor information
  performedBy: varchar("performed_by").notNull().references(() => users.id),
  performedByRole: text("performed_by_role").notNull(), // 'superadmin', 'org_admin', 'primary_admin'
  
  // Change details (JSON for flexibility)
  previousValue: jsonb("previous_value"), // e.g., { licenses: 50 }
  newValue: jsonb("new_value"), // e.g., { licenses: 75 }
  affectedUserId: varchar("affected_user_id").references(() => users.id), // For admin/student actions
  
  // Timestamps
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("idx_org_events_organization").on(table.organizationId),
  index("idx_org_events_type").on(table.eventType),
  index("idx_org_events_performed_by").on(table.performedBy),
  index("idx_org_events_created_at").on(table.createdAt),
]);

export const organizationEventsRelations = relations(organizationEvents, ({ one }) => ({
  organization: one(organizations, {
    fields: [organizationEvents.organizationId],
    references: [organizations.id],
  }),
  performer: one(users, {
    fields: [organizationEvents.performedBy],
    references: [users.id],
  }),
}));

export type OrganizationEvent = typeof organizationEvents.$inferSelect;
export const insertOrganizationEventSchema = createInsertSchema(organizationEvents).omit({
  id: true,
  createdAt: true,
});
export type InsertOrganizationEvent = z.infer<typeof insertOrganizationEventSchema>;

// =============================================================================
// ORGANIZATION CONSENT — the school's recorded act
// =============================================================================

/**
 * THE SCHOOL CONSENTS ONCE, AT ENROLMENT, AS A RECORDED ACT BY A NAMED ADMIN.
 *
 * The students are 13-18. The school creates and manages their accounts on their
 * behalf, so the school — not the student — is the consenting party, and the
 * record has to say who at the school did it, when, against which documents, and
 * what exactly they asserted.
 *
 * APPEND-ONLY. One row per attestation act. There is no "current" flag and no
 * UPDATE path: re-attestation (a new policy version, a new admin) INSERTs, and
 * the current attestation is the most recent row for the organization. That is
 * deliberate — history is load-bearing here, because which attestation covered a
 * given student depends on that student's enrolment date, and an overwrite
 * destroys exactly that.
 *
 * WHY NOT organization_events. Two reasons, and the second is the one that
 * decided it. Its event_type is free text with no uniqueness, so "this school
 * has consented" is not a queryable, enforceable state — and this table IS the
 * enrolment gate. And its rows are deleted with the organization
 * (server/services/organizationDeletion.ts), which these are not; see the retention note
 * below. An organization_events row IS written alongside each attestation
 * ('consent_attested'), so the act appears in the activity log admins already
 * read. The event is the visible trace; this table is the record.
 *
 * WHY NOT COLUMNS ON organizations. Same reason as append-only: one row per org
 * makes re-attestation an overwrite.
 *
 * NO WITHDRAWAL COLUMN, DELIBERATELY. Withdrawal is per-student and must not
 * route through the school — the school is the party whose consent is being
 * relied upon, so it cannot also be the gatekeeper of withdrawal. A withdrawal
 * flag on the school's record would model precisely the thing that design rules
 * out. Student withdrawal lives on the student's own routes.
 */
export const organizationConsents = pgTable("organization_consents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  /**
   * NULLABLE, AND ON DELETE SET NULL — this row OUTLIVES the organization.
   *
   * organization_events rows are deleted when an org is deleted; these are not,
   * and server/services/organizationDeletion.ts deliberately does NOT remove them. What
   * this record evidences is that processing had a lawful basis, and that
   * question is asked most sharply AFTER the data is gone. A record that
   * evaporates with its subject cannot answer it.
   *
   * organizationName is denormalised for the same reason: after the FK nulls,
   * the row must still name the school it belonged to.
   *
   * THE COST, STATED RATHER THAN HIDDEN: a row for a school that no longer
   * exists still carries an ex-admin's name and email. That is accepted here —
   * naming the person who attested is the accountability the record exists to
   * provide, not incidental PII — but it is a real retention decision and should
   * be revisited if a retention schedule is ever written.
   */
  organizationId: varchar("organization_id").references(() => organizations.id, { onDelete: "set null" }),
  organizationName: text("organization_name").notNull(),

  /**
   * TWO SEPARABLE CLAIMS, STORED SEPARATELY. Never collapse these into one
   * boolean or one blob: the second is the one carrying the legal weight, and an
   * auditor will ask which was asserted, not whether "consent" was given.
   */
  consentsToProcessing: boolean("consents_to_processing").notNull(),
  attestsGuardianConsent: boolean("attests_guardian_consent").notNull(),

  /**
   * WHO, IN WHAT CAPACITY. The FK is a convenience for joins; the denormalised
   * name and email are the identity. An attestation that dissolves when its
   * author leaves the school is not a record, so the user row is allowed to go
   * without taking the evidence with it.
   */
  performedBy: varchar("performed_by").references(() => users.id, { onDelete: "set null" }),
  performedByRole: text("performed_by_role").notNull(), // 'org_admin' | 'superadmin'
  performedByName: text("performed_by_name").notNull(),
  performedByEmail: text("performed_by_email").notNull(),

  /**
   * WHICH DOCUMENTS. policyVersion is the boot-time content hash of the legal
   * documents as served (server/utils/policyVersion.ts); policyLastUpdated is
   * the human string that was actually on the page, kept because it is what the
   * admin saw; policyLocale is which of en/ar they were served, because the two
   * files drift independently.
   */
  policyVersion: text("policy_version").notNull(),
  policyLastUpdated: text("policy_last_updated").notNull(),
  policyLocale: text("policy_locale").notNull(),

  /**
   * CHANNEL EVIDENCE, AND IT IS THIN — do not describe it as a signature. This
   * is what a web form can honestly produce: where the request came from, what
   * browser sent it, and a hash of the exact attestation wording rendered, so
   * that a later reword cannot be mistaken for what this admin agreed to.
   */
  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  attestationTextHash: text("attestation_text_hash").notNull(),

  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("idx_org_consents_organization").on(table.organizationId),
  index("idx_org_consents_created_at").on(table.createdAt),
]);

export const organizationConsentsRelations = relations(organizationConsents, ({ one }) => ({
  organization: one(organizations, {
    fields: [organizationConsents.organizationId],
    references: [organizations.id],
  }),
  performer: one(users, {
    fields: [organizationConsents.performedBy],
    references: [users.id],
  }),
}));

export type OrganizationConsent = typeof organizationConsents.$inferSelect;
export const insertOrganizationConsentSchema = createInsertSchema(organizationConsents).omit({
  id: true,
  createdAt: true,
});
export type InsertOrganizationConsent = z.infer<typeof insertOrganizationConsentSchema>;

// =============================================================================
// ORGANIZATION DELETION — the record that a school was deleted
// =============================================================================

/**
 * ONE ROW PER SCHOOL DELETION, written in the same transaction as the delete
 * (server/services/organizationDeletion.ts), so it exists if and only if the
 * deletion committed.
 *
 * NOT organization_events: that table's organization_id is NOT NULL with no
 * cascade, so an event about a school cannot outlive the school — the bulk
 * delete's attempt to write one after the delete is the bug this replaced.
 *
 * organization_id HAS NO FOREIGN KEY, deliberately: the organization is gone by
 * definition. organization_name is denormalised for the same reason.
 *
 * performed_by is ON DELETE SET NULL with the performer's name and email
 * denormalised, the organization_consents pattern. The performer's identity
 * outlives their own erasure. That is a RECORDED DECISION — FOLLOWUP.md,
 * "ORGANIZATION DELETION RECORD — DECIDED 2026-09-14" — not an oversight to tidy.
 * performed_by_email is nullable because a superadmin can be identified by role
 * alone and may have no email.
 *
 * Matches server/migrations/026_organization_deletions.sql exactly.
 */
export const organizationDeletions = pgTable("organization_deletions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  organizationId: varchar("organization_id").notNull(),
  organizationName: text("organization_name").notNull(),

  performedBy: varchar("performed_by").references(() => users.id, { onDelete: "set null" }),
  performedByRole: text("performed_by_role").notNull(),
  performedByName: text("performed_by_name").notNull(),
  performedByEmail: text("performed_by_email"),

  // What the deletion took with it. Never students: the sequence refuses while
  // any are enrolled.
  adminMembersRemoved: integer("admin_members_removed").notNull(),
  eventsRemoved: integer("events_removed").notNull(),
  filesRemoved: integer("files_removed").notNull(),
  questionsDetached: integer("questions_detached").notNull(),

  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("idx_org_deletions_organization").on(table.organizationId),
  index("idx_org_deletions_created_at").on(table.createdAt),
]);

export type OrganizationDeletion = typeof organizationDeletions.$inferSelect;

// =============================================================================
// SCORING METHODOLOGY CONFIGURATION (Superadmin-managed)
// =============================================================================

// Scoring Tiers - defines Free vs Premium tier configurations
export const scoringTiers = pgTable("scoring_tiers", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  key: text("key").notNull().unique(), // 'basic', 'premium', 'group'
  name: text("name").notNull(), // 'Free Assessment', 'Premium Assessment', etc.
  description: text("description"),
  isActive: boolean("is_active").notNull().default(true),
  displayOrder: integer("display_order").notNull().default(0),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Tier Component Weights - per-tier weight configuration for each component
export const tierComponentWeights = pgTable("tier_component_weights", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  tierId: varchar("tier_id").notNull().references(() => scoringTiers.id, { onDelete: "cascade" }),
  componentId: varchar("component_id").notNull().references(() => assessmentComponents.id, { onDelete: "cascade" }),
  weight: real("weight").notNull().default(0), // Percentage weight (0-100)
  isEnabled: boolean("is_enabled").notNull().default(true), // Whether this component is active for this tier
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  uniqueIndex("idx_tier_component_unique").on(table.tierId, table.componentId),
]);

export const tierComponentWeightsRelations = relations(tierComponentWeights, ({ one }) => ({
  tier: one(scoringTiers, {
    fields: [tierComponentWeights.tierId],
    references: [scoringTiers.id],
  }),
  component: one(assessmentComponents, {
    fields: [tierComponentWeights.componentId],
    references: [assessmentComponents.id],
  }),
}));

// Component Parameters - fine-tuning parameters for each component (thresholds, multipliers, etc.)
export const componentParameters = pgTable("component_parameters", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  componentId: varchar("component_id").notNull().references(() => assessmentComponents.id, { onDelete: "cascade" }),
  parameterKey: text("parameter_key").notNull(), // e.g., 'threshold', 'multiplier', 'minScore'
  parameterValue: text("parameter_value").notNull(), // Stored as string, parsed based on type
  parameterType: text("parameter_type").notNull().default("number"), // 'number', 'string', 'boolean', 'json'
  description: text("description"),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  uniqueIndex("idx_component_parameter_unique").on(table.componentId, table.parameterKey),
]);

export const componentParametersRelations = relations(componentParameters, ({ one }) => ({
  component: one(assessmentComponents, {
    fields: [componentParameters.componentId],
    references: [assessmentComponents.id],
  }),
}));

// LLM Prompt Templates - configurable prompts for premium narrative generation
export const llmPromptTemplates = pgTable("llm_prompt_templates", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  key: text("key").notNull().unique(), // 'career_reasoning', 'work_style_fit', 'strengths_growth', 'action_steps', 'education_pathways'
  name: text("name").notNull(), // User-friendly name
  description: text("description"),
  systemPrompt: text("system_prompt").notNull(), // System context for LLM
  userPromptTemplate: text("user_prompt_template").notNull(), // Template with {{placeholders}}
  model: text("model").notNull().default("claude-sonnet-4-6"), // LLM model to use
  maxTokens: integer("max_tokens").notNull().default(1000),
  temperature: real("temperature").notNull().default(0.7),
  isActive: boolean("is_active").notNull().default(true),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// API Credentials - secure storage for external API keys
export const apiCredentials = pgTable("api_credentials", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  provider: text("provider").notNull().unique(), // 'openai', 'anthropic', etc.
  apiKey: text("api_key").notNull(), // Encrypted API key
  isActive: boolean("is_active").notNull().default(true),
  lastTestedAt: timestamp("last_tested_at"),
  lastTestResult: text("last_test_result"), // 'success', 'failed', error message
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

// Scoring Configuration Change Log - audit trail
export const scoringConfigChangeLog = pgTable("scoring_config_change_log", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  changedBy: varchar("changed_by").notNull().references(() => users.id),
  changeType: text("change_type").notNull(), // 'tier_weight', 'component_parameter', 'prompt_template', 'api_credential'
  entityType: text("entity_type").notNull(), // 'tier_component_weight', 'component_parameter', 'llm_prompt_template', 'api_credential'
  entityId: varchar("entity_id").notNull(),
  previousValue: jsonb("previous_value"),
  newValue: jsonb("new_value"),
  changeDescription: text("change_description"),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("idx_scoring_change_log_changed_by").on(table.changedBy),
  index("idx_scoring_change_log_entity").on(table.entityType, table.entityId),
  index("idx_scoring_change_log_created_at").on(table.createdAt),
]);

export const scoringConfigChangeLogRelations = relations(scoringConfigChangeLog, ({ one }) => ({
  changer: one(users, {
    fields: [scoringConfigChangeLog.changedBy],
    references: [users.id],
  }),
}));

// Type exports for new tables
export type ScoringTier = typeof scoringTiers.$inferSelect;
export const insertScoringTierSchema = createInsertSchema(scoringTiers).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertScoringTier = z.infer<typeof insertScoringTierSchema>;

export type TierComponentWeight = typeof tierComponentWeights.$inferSelect;
export const insertTierComponentWeightSchema = createInsertSchema(tierComponentWeights).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertTierComponentWeight = z.infer<typeof insertTierComponentWeightSchema>;

export type ComponentParameter = typeof componentParameters.$inferSelect;
export const insertComponentParameterSchema = createInsertSchema(componentParameters).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertComponentParameter = z.infer<typeof insertComponentParameterSchema>;

export type LlmPromptTemplate = typeof llmPromptTemplates.$inferSelect;
export const insertLlmPromptTemplateSchema = createInsertSchema(llmPromptTemplates).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertLlmPromptTemplate = z.infer<typeof insertLlmPromptTemplateSchema>;

export type ApiCredential = typeof apiCredentials.$inferSelect;
export const insertApiCredentialSchema = createInsertSchema(apiCredentials).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
  lastTestedAt: true,
  lastTestResult: true,
});
export type InsertApiCredential = z.infer<typeof insertApiCredentialSchema>;

export type ScoringConfigChangeLog = typeof scoringConfigChangeLog.$inferSelect;
export const insertScoringConfigChangeLogSchema = createInsertSchema(scoringConfigChangeLog).omit({
  id: true,
  createdAt: true,
});
export type InsertScoringConfigChangeLog = z.infer<typeof insertScoringConfigChangeLogSchema>;

// ============================================
// School Rewards System - Quiz Contributions
// ============================================

// Contribution Submissions - schools submit batches of quiz questions for review
export const contributionSubmissions = pgTable("contribution_submissions", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: varchar("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  submittedByUserId: varchar("submitted_by_user_id").notNull().references(() => users.id),
  
  // Content metadata
  countryId: varchar("country_id").notNull().references(() => countries.id),
  curriculum: text("curriculum").notNull(),
  subject: text("subject").notNull(),
  grade: integer("grade").notNull(), // 8-12
  
  // Submitted questions (JSON array before approval)
  questions: jsonb("questions").notNull(), // Array of question objects
  totalQuestions: integer("total_questions").notNull(),
  
  // LLM Pre-verification (automatic quality check)
  llmVerificationStatus: text("llm_verification_status").default("pending"), // pending, verified, failed, unavailable (check did not run)
  llmVerificationScore: integer("llm_verification_score"), // 0-100 quality score
  llmVerificationFeedback: jsonb("llm_verification_feedback"), // Per-question feedback from LLM
  llmVerifiedAt: timestamp("llm_verified_at"),
  
  // Review status (manual superadmin review after LLM verification)
  status: text("status").notNull().default("pending"), // pending, llm_verified, in_review, approved, rejected, needs_changes
  reviewedByUserId: varchar("reviewed_by_user_id").references(() => users.id),
  reviewedAt: timestamp("reviewed_at"),
  reviewFeedback: text("review_feedback"), // Reviewer comments
  
  // Approval tracking
  approvedCount: integer("approved_count").default(0),
  rejectedCount: integer("rejected_count").default(0),
  creditsAwarded: integer("credits_awarded").default(0), // Assessment credits earned (approved / 5)
  rewardAllocated: boolean("reward_allocated").notNull().default(false), // Has superadmin allocated the reward?
  
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("contribution_submissions_org_idx").on(table.organizationId),
  index("contribution_submissions_status_idx").on(table.status),
  index("contribution_submissions_country_idx").on(table.countryId),
]);

export const contributionSubmissionsRelations = relations(contributionSubmissions, ({ one, many }) => ({
  organization: one(organizations, {
    fields: [contributionSubmissions.organizationId],
    references: [organizations.id],
  }),
  submittedBy: one(users, {
    fields: [contributionSubmissions.submittedByUserId],
    references: [users.id],
  }),
  reviewedBy: one(users, {
    fields: [contributionSubmissions.reviewedByUserId],
    references: [users.id],
  }),
  country: one(countries, {
    fields: [contributionSubmissions.countryId],
    references: [countries.id],
  }),
  rewards: many(contributionRewards),
}));

// Contribution Rewards - log of credits awarded to organizations
export const contributionRewards = pgTable("contribution_rewards", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  organizationId: varchar("organization_id").notNull().references(() => organizations.id, { onDelete: "cascade" }),
  submissionId: varchar("submission_id").notNull().references(() => contributionSubmissions.id, { onDelete: "cascade" }),
  
  creditsAwarded: integer("credits_awarded").notNull(),
  approvedQuestions: integer("approved_questions").notNull(),
  reason: text("reason").notNull(), // e.g., "5 approved questions = 1 credit"
  
  awardedByUserId: varchar("awarded_by_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("contribution_rewards_org_idx").on(table.organizationId),
  index("contribution_rewards_submission_idx").on(table.submissionId),
]);

/**
 * PEER REVIEW — schools checking each other's contributed questions.
 *
 * A submission that passes the automatic LLM check used to wait for a
 * superadmin, which does not scale past a handful of schools and puts one
 * person's judgement behind every question in the bank. Schools teaching the
 * curriculum are better placed to say whether a question is right, and there
 * are many of them.
 *
 * THE RULES, and each one is load-bearing:
 *
 *   MAJORITY OF THREE. Three reviews are collected and two agreeing decides.
 *   Small enough that a submission is not left waiting for reviewers who never
 *   come, large enough that no single school decides alone.
 *
 *   BLIND. A reviewer is never shown who wrote the question. The queue
 *   endpoint omits the author's organization and user entirely rather than
 *   relying on the client not to render them -- a field that reaches the
 *   browser has been disclosed, whatever the UI does with it.
 *
 *   NEVER YOUR OWN, across countries too. The unique index below stops a
 *   school voting twice; the author check in the route stops it voting on
 *   itself. Both are needed: the index cannot see who wrote the submission.
 *
 *   CREDIT FOLLOWS THE MAJORITY. A reviewer is credited only if their vote
 *   matched the outcome. Crediting every review regardless would pay a school
 *   to approve everything unread as fast as it could click, which is the
 *   cheapest way to earn and would quietly destroy the bank it is meant to
 *   protect.
 *
 *   REJECTED IS DISCARDED. A rejected submission's questions never enter the
 *   bank, and the authoring school sees the outcome and the reviewers'
 *   comments -- anonymously, since blind runs both ways.
 */
export const REVIEWS_REQUIRED = 3;
export const REVIEW_MAJORITY = 2;

export const contributionReviews = pgTable("contribution_reviews", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  submissionId: varchar("submission_id").notNull()
    .references(() => contributionSubmissions.id, { onDelete: "cascade" }),

  /** The reviewing SCHOOL. One vote per school, not per administrator. */
  reviewerOrgId: varchar("reviewer_org_id").notNull()
    .references(() => organizations.id, { onDelete: "cascade" }),
  /** Which administrator cast it -- for accountability, never shown to the author. */
  reviewerUserId: varchar("reviewer_user_id").notNull().references(() => users.id),

  vote: text("vote").notNull(), // 'approve' | 'reject'
  comment: text("comment"),

  createdAt: timestamp("created_at").notNull().defaultNow(),
}, (table) => [
  index("contribution_reviews_submission_idx").on(table.submissionId),
  index("contribution_reviews_org_idx").on(table.reviewerOrgId),
  // One vote per school per submission. Without this a school with two
  // administrators could supply a majority by itself.
  uniqueIndex("contribution_reviews_one_per_org").on(table.submissionId, table.reviewerOrgId),
  check("contribution_reviews_vote_check", sql`${table.vote} IN ('approve', 'reject')`),
]);

export const contributionReviewsRelations = relations(contributionReviews, ({ one }) => ({
  submission: one(contributionSubmissions, {
    fields: [contributionReviews.submissionId],
    references: [contributionSubmissions.id],
  }),
  reviewerOrg: one(organizations, {
    fields: [contributionReviews.reviewerOrgId],
    references: [organizations.id],
  }),
}));

export type ContributionReview = typeof contributionReviews.$inferSelect;

export const contributionRewardsRelations = relations(contributionRewards, ({ one }) => ({
  organization: one(organizations, {
    fields: [contributionRewards.organizationId],
    references: [organizations.id],
  }),
  submission: one(contributionSubmissions, {
    fields: [contributionRewards.submissionId],
    references: [contributionSubmissions.id],
  }),
  awardedBy: one(users, {
    fields: [contributionRewards.awardedByUserId],
    references: [users.id],
  }),
}));

// Type exports for contribution system
export type ContributionSubmission = typeof contributionSubmissions.$inferSelect;
export const insertContributionSubmissionSchema = createInsertSchema(contributionSubmissions).omit({
  id: true,
  status: true,
  reviewedByUserId: true,
  reviewedAt: true,
  reviewFeedback: true,
  approvedCount: true,
  rejectedCount: true,
  creditsAwarded: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertContributionSubmission = z.infer<typeof insertContributionSubmissionSchema>;

export type ContributionReward = typeof contributionRewards.$inferSelect;
export const insertContributionRewardSchema = createInsertSchema(contributionRewards).omit({
  id: true,
  createdAt: true,
});
export type InsertContributionReward = z.infer<typeof insertContributionRewardSchema>;

// System Configuration - superadmin-managed settings
export const systemConfig = pgTable("system_config", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  key: varchar("key", { length: 100 }).notNull().unique(),
  value: text("value").notNull(),
  description: text("description"),
  category: varchar("category", { length: 50 }).notNull().default("general"),
  dataType: varchar("data_type", { length: 20 }).notNull().default("string"), // string, number, boolean, json
  updatedByUserId: varchar("updated_by_user_id").references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("system_config_key_idx").on(table.key),
  index("system_config_category_idx").on(table.category),
]);

export type SystemConfig = typeof systemConfig.$inferSelect;
export const insertSystemConfigSchema = createInsertSchema(systemConfig).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertSystemConfig = z.infer<typeof insertSystemConfigSchema>;

// System Announcements - broadcast messages to all users/schools
export const systemAnnouncements = pgTable("system_announcements", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  title: text("title").notNull(),
  content: text("content").notNull(),
  type: varchar("type", { length: 20 }).notNull().default("info"), // info, warning, success, error
  targetAudience: varchar("target_audience", { length: 30 }).notNull().default("all"), // all, org_admins, students, premium
  isActive: boolean("is_active").notNull().default(true),
  isPinned: boolean("is_pinned").notNull().default(false), // Pinned announcements show at top
  backgroundColor: varchar("background_color", { length: 20 }).default("#ffffff"), // Custom background color for sticky note style
  publishAt: timestamp("publish_at"), // Optional scheduled publish date (announcement goes live on this date)
  expiresAt: timestamp("expires_at"), // Optional expiration date
  titleAr: text("title_ar"), // Arabic translation of title
  contentAr: text("content_ar"), // Arabic translation of content
  createdByUserId: varchar("created_by_user_id").notNull().references(() => users.id),
  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
}, (table) => [
  index("system_announcements_active_idx").on(table.isActive),
  index("system_announcements_target_idx").on(table.targetAudience),
]);

export const systemAnnouncementsRelations = relations(systemAnnouncements, ({ one }) => ({
  createdBy: one(users, {
    fields: [systemAnnouncements.createdByUserId],
    references: [users.id],
  }),
}));

export type SystemAnnouncement = typeof systemAnnouncements.$inferSelect;
export const insertSystemAnnouncementSchema = createInsertSchema(systemAnnouncements).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertSystemAnnouncement = z.infer<typeof insertSystemAnnouncementSchema>;

// ============================================
// LLM Narrative Cache
// ============================================

export const llmNarrativeCache = pgTable("llm_narrative_cache", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  assessmentId: varchar("assessment_id").notNull().references(() => assessments.id, { onDelete: "cascade" }),
  careerId: varchar("career_id").notNull().references(() => careers.id, { onDelete: "cascade" }),
  promptKey: text("prompt_key").notNull(),
  language: varchar("language", { length: 10 }).notNull().default("en"),
  narrative: text("narrative").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  uniqueIndex("llm_narrative_cache_unique_idx").on(table.assessmentId, table.careerId, table.promptKey, table.language),
  index("llm_narrative_cache_assessment_idx").on(table.assessmentId),
  index("llm_narrative_cache_prompt_key_idx").on(table.promptKey),
]);

export type LlmNarrativeCache = typeof llmNarrativeCache.$inferSelect;

// =============================================================================
// CHILD PROFILE — the one child a parent-registers account holds
// =============================================================================

/**
 * The self-pay route's individual buyer is now a parent registering FOR a
 * child, not for themselves (docs/parent-registers-scoping.md). This is the
 * child's identity, held once, independent of any single assessment row — the
 * same reason organization_members.date_of_birth replaced a re-typed age
 * (server/migrations/017_drop_student_age.sql): a name/DOB/grade typed fresh
 * on every assessment drifts, a fact recorded once at registration does not.
 *
 * ONE ROW PER ACCOUNT, ENFORCED, NOT CONVENTIONAL. `guardianUserId` is
 * `.unique()` — "a parent registers twice for two children" (the decision
 * this table implements) is a schema-level invariant here, the same way
 * `organizationMembers.userId` being `.unique()` is what proves "one school
 * per student" rather than merely rendering that way.
 *
 * NO `ON DELETE CASCADE`. This codebase's established pattern for a user's
 * dependent rows is explicit, ordered deletes inside the erasure transaction
 * (server/services/accountErasure.ts, and — for the same problem one level
 * removed — server/services/guestAssessmentExpiry.ts), not a database
 * cascade: `organizationDeletion.ts` names exactly this trade-off and picks
 * ordering over cascades. A bare FK here means `DELETE /api/users/me` must
 * delete this row explicitly before deleting `users`, which
 * accountErasure.ts now does — see the entry there.
 *
 * THE DATE OF BIRTH ITSELF NEVER REACHES THE CHILD'S OWN BROWSER. Same rule
 * as `organizationMembers.dateOfBirth` (auth.routes.ts): age is derived fresh
 * per assessment via `ageOnDate`, this column is not sent in that response.
 *
 * `countryId`/`curriculum` live here, not derived from an organization —
 * there is no school to hold them for this population, so what
 * `resolveSchoolOwnedFields` reads from `organizations` for a school student,
 * the equivalent resolver for this population reads from this row instead.
 */
export const childProfiles = pgTable("child_profiles", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),
  guardianUserId: varchar("guardian_user_id").notNull().unique().references(() => users.id),

  name: text("name").notNull(),
  dateOfBirth: date("date_of_birth", { mode: "string" }).notNull(),
  gender: text("gender").notNull(),
  grade: text("grade").notNull(),
  countryId: varchar("country_id").references(() => countries.id),
  curriculum: text("curriculum"),

  createdAt: timestamp("created_at").defaultNow(),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const childProfilesRelations = relations(childProfiles, ({ one }) => ({
  guardian: one(users, {
    fields: [childProfiles.guardianUserId],
    references: [users.id],
  }),
}));

export type ChildProfile = typeof childProfiles.$inferSelect;
export const insertChildProfileSchema = createInsertSchema(childProfiles).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});
export type InsertChildProfile = z.infer<typeof insertChildProfileSchema>;

// =============================================================================
// CHILD GUARDIAN CONSENT — the parent's own, first-person consent act
// =============================================================================

/**
 * `organization_consents` exists because a SCHOOL attests, second-hand, that
 * it holds guardian consent for a cohort it did not name. A parent registering
 * their own child is the opposite shape on both axes that table was built
 * around: exactly one named subject, never a cohort, and a FIRST-PERSON claim
 * ("I am this child's guardian and I consent"), not an institution vouching
 * for consent it says it separately obtained. One table cannot honestly serve
 * both (docs/parent-registers-scoping.md §2) — this reuses the PATTERN, not
 * the table.
 *
 * NO CHILD REFERENCE COLUMN. `organization_consents` needs `organizationId`
 * because one school's attestation covers many students. This table never
 * does: `child_profiles.guardian_user_id` is `.unique()`, so `performedBy`
 * (the parent) already identifies the one account and the one subject it can
 * ever hold. Adding a `childProfileId` column here would be a foreign key to
 * a fact this table does not need to express.
 *
 * `attestsGuardianRelationship`, not `attestsGuardianConsent` — the org
 * table's boolean names an institution's claim about consent it says it holds
 * for someone else. This one is the parent's own claim about who they are to
 * this child, paired with `consentsToProcessing` the same two-separable-claims
 * way (never collapse them: an auditor asks which was asserted).
 *
 * `performedBy` IS ON DELETE SET NULL, with `performedByName`/`performedByEmail`
 * denormalised — same reasoning and same accepted cost as
 * `organizationConsents`: an attestation that dissolves when its author's
 * account is erased is not a record, so this row deliberately outlives the
 * parent's own erasure even though `child_profiles` does not (see the entry
 * there). Recorded as a decision in FOLLOWUP.md, not left to be "discovered"
 * as an inconsistency between the two tables.
 */
export const childGuardianConsents = pgTable("child_guardian_consents", {
  id: varchar("id").primaryKey().default(sql`gen_random_uuid()`),

  consentsToProcessing: boolean("consents_to_processing").notNull(),
  attestsGuardianRelationship: boolean("attests_guardian_relationship").notNull(),

  performedBy: varchar("performed_by").references(() => users.id, { onDelete: "set null" }),
  performedByName: text("performed_by_name").notNull(),
  performedByEmail: text("performed_by_email").notNull(),

  policyVersion: text("policy_version").notNull(),
  policyLastUpdated: text("policy_last_updated").notNull(),
  policyLocale: text("policy_locale").notNull(),

  ipAddress: text("ip_address"),
  userAgent: text("user_agent"),
  attestationTextHash: text("attestation_text_hash").notNull(),

  createdAt: timestamp("created_at").defaultNow(),
}, (table) => [
  index("idx_child_guardian_consents_performed_by").on(table.performedBy),
]);

export const childGuardianConsentsRelations = relations(childGuardianConsents, ({ one }) => ({
  performer: one(users, {
    fields: [childGuardianConsents.performedBy],
    references: [users.id],
  }),
}));

export type ChildGuardianConsent = typeof childGuardianConsents.$inferSelect;
export const insertChildGuardianConsentSchema = createInsertSchema(childGuardianConsents).omit({
  id: true,
  createdAt: true,
});
export type InsertChildGuardianConsent = z.infer<typeof insertChildGuardianConsentSchema>;
