import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { useLocation } from "wouter";
import { useAuth } from "@/hooks/useAuth";
import { ProgressTracker } from "@/components/ProgressTracker";
import { Button } from "@/components/ui/button";
import { DemographicsStep } from "@/components/assessment/DemographicsStep";
import { SchoolConsentNotice } from "@/components/assessment/SchoolConsentNotice";
import { ParentConsentNotice } from "@/components/assessment/ParentConsentNotice";
import { SubjectsStep } from "@/components/assessment/SubjectsStep";
import { InterestsStep } from "@/components/assessment/InterestsStep";
import RiasecStep, { type RiasecScores } from "@/components/RiasecStep";
import CVQStep from "@/components/CVQStep";
import { CountryStep } from "@/components/assessment/CountryStep";
import { AspirationsStep } from "@/components/assessment/AspirationsStep";
import { QuizStep } from "@/components/assessment/QuizStep";
import { GraduationCap, LogIn, LogOut, User, ClipboardCheck, CalendarDays, Building2, BarChart, Shield, FileQuestion, RotateCcw, PlayCircle, Loader2 } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { useTranslation } from "react-i18next";
import { withReturnTo, currentPathWithQuery } from "@/lib/returnTo";
import type { Assessment as AssessmentRecord } from "@shared/schema";
import { useAssessmentAvailability } from "@/hooks/useAssessmentAvailability";
import { PageLayout } from "@/components/layout/PageLayout";
import { Footer } from "@/components/layout/Footer";
import { homePathFor } from "@/lib/signInDestination";
import { deriveFreeResumeStep, finalInputStep, pickDraftToResume, totalStepsForTier } from "@shared/assessmentFlow";
import { FREE_ASSESSMENT_CAP } from "@shared/assessmentLimits";
import { toCanonicalGrade } from "@shared/grade";

// v2 — Phase 3 renumbered the FREE step order (Country and Interests swapped
// sides of the Quiz; Personality was removed). A v1 draft encodes the OLD
// numbering, and a step number from one order cannot be translated into the
// other: resuming v1 at its stored step drops the student into a step whose
// prerequisites were never collected, and generation then 400s on a component
// they were never shown. Bumping the key means a v1 draft is DISCARDED rather
// than misinterpreted; LEGACY_DRAFT_KEYS evicts it so it cannot linger.
//
// This covers sessionStorage only. The same hazard in the DATABASE
// (assessments.currentStep, read by cross-device resume) cannot be fixed by a
// key bump — see deriveFreeResumeStep in shared/assessmentFlow.ts.
const DRAFT_KEY = "fp_assessment_draft_v2";
const LEGACY_DRAFT_KEYS = ["fp_assessment_draft"];

/**
 * The assessmentId inside the sessionStorage draft, or null if there is no
 * readable one.
 *
 * Exists because the draft is no longer unconditionally authoritative: the
 * profile's history sends "resume THIS row" as ?assessmentId=, and answering
 * with whatever happens to be in sessionStorage would resume a different
 * assessment than the one the student clicked.
 */
function storedDraftAssessmentId(): string | null {
  try {
    const raw = sessionStorage.getItem(DRAFT_KEY);
    if (!raw) return null;
    return (JSON.parse(raw) as { assessmentId?: string })?.assessmentId ?? null;
  } catch {
    return null;
  }
}

const POLL_INTERVAL_MS = 2000;
const MAX_POLL_ATTEMPTS = 45; // ~90 s — generous ceiling for slow generation under load

interface AssessmentData {
  name: string;
  age: number | null;
  grade: string;
  gender: string;
  consentGiven: boolean;
  favoriteSubjects: string[];
  prioritySubjects: string[]; // Up to 3 subjects marked as priority (get more quiz questions)
  interests: string[];
  riasecResponses: Record<string, number>; // RIASEC responses (premium users only)
  cvqResponses: Record<string, number>; // CVQ values responses (premium users only)
  countryId: string;
  curriculum: string; // Curriculum chosen alongside the country (persisted; the quiz filters on it)
  careerAspirations: string[];
  strengths: string[];
}

export default function Assessment() {
  const { t } = useTranslation("assessment");
  const tCommon = useTranslation("common").t;
  useEffect(() => { document.title = `${t("pageTitle")} | ${t("appName")}`; }, [t]);

  const [, setLocation] = useLocation();
  const { user, isAuthenticated, isLoading } = useAuth();
  // Sent by /api/auth/user for school students only, computed from the member
  // row already loaded there. An explicit flag rather than something inferred
  // from `predefinedAge` being null, for the reason auth.routes.ts records: a
  // missing value and a missing school record are different facts, and deriving
  // one from the other is how `!!predefinedGrade` came to stand in for "is a
  // school student".
  const schoolDataIncomplete = (user as any)?.schoolDataIncomplete === true;

  // ONE membership concept in this file. useAssessmentAvailability now derives
  // it from the organization_members row, via /api/auth/user's isOrgStudent
  // decoration — the same test the server's field lock uses (14459a4) — so the
  // second local this page briefly kept was the same value from the same source
  // under a different name, and is gone.
  //
  // THREE-STATE: undefined while auth is unresolved. Passed to the steps
  // uncoerced, because `!!undefined` answers "not a school student" for a
  // student we have not identified yet and unlocks five fields the server is
  // about to overwrite (15203ec).
  const {
    isOrgStudent,
    isLoading: availLoading,
    hasAvailable,
    hasInProgress,
    completedReportId,
    isFreeCapReached,
    sameGradeAlreadyCharged,
    repeatBlocked,
    licenceMissing,
    personalPoolEmpty,
    chargedGrades,
  } = useAssessmentAvailability();
  // The taker has read the repeat warning below and chosen to go on anyway.
  const [repeatAcknowledged, setRepeatAcknowledged] = useState(false);

  // WHICH POPULATION OWNS THE LOCKED FIELDS — a second, narrower question
  // than isOrgStudent, which drives isPremiumFlow and the terminal screens
  // above and stays exactly as it is for a parent-registers account (not an
  // org student, correctly). This is passed to DemographicsStep/CountryStep
  // only, for locking the six demographic fields and choosing the right
  // consent notice (docs/parent-registers-scoping.md item 3).
  //
  // FOUR-STATE, mirroring isOrgStudent: undefined while auth is unresolved.
  // isOrgStudent === false leaves open whether this is a parent-registers
  // account or a genuinely free one; user.childProfileCreatedAt (present
  // only once /api/auth/user has resolved — the same moment isOrgStudent
  // does, since both come from the same useAuth() call) is what decides
  // between them.
  const subjectSource: 'org' | 'parentRegistered' | 'free' | undefined =
    isOrgStudent === undefined
      ? undefined
      : isOrgStudent
        ? 'org'
        : (user as any)?.childProfileCreatedAt
          ? 'parentRegistered'
          : 'free';

  const { toast } = useToast();
  const [currentStep, setCurrentStep] = useState(1);
  const [isGuest, setIsGuest] = useState(false);
  const [assessmentId, setAssessmentId] = useState<string | null>(null);
  const [isGenerating, setIsGenerating] = useState(false);
  // An individual's second report for the same grade: the server answers 409
  // SAME_GRADE_REPEAT on create, this asks, and a yes re-sends with
  // confirmRepeat. The ref, not state, carries the yes into handleNext, which
  // reads it in the same tick the dialog closes.
  //
  // ASKED ON STEP 1, WHERE THE GRADE IS CHOSEN (owner, 2026-11-19), from the
  // charged grades /api/licenses/me returns; the 409 on create is still the
  // control and still opens the same dialog if it fires. "Change grade" goes
  // back to step 1. The yes is remembered FOR THAT GRADE, so choosing another
  // charged grade afterwards asks again.
  const [sameGradePrompt, setSameGradePrompt] = useState(false);
  const confirmedRepeatGradeRef = useRef<string | null>(null);
  const [aspirationsError, setAspirationsError] = useState<string | null>(null);
  // Set from the PATCH that discarded an unsubmitted quiz because the student
  // changed their subjects (assessment.routes.ts). Lives here rather than in
  // QuizStep because the PATCH happens on step 3, before QuizStep exists.
  const [quizDiscarded, setQuizDiscarded] = useState(false);
  const [resumePrompt, setResumePrompt] = useState<{
    assessmentId: string;
    currentStep: number;
    assessmentData: AssessmentData;
  } | null>(null);
  const [apiResumeChecked, setApiResumeChecked] = useState(false);
  // Polling state: true while we're waiting for an in-flight generation to complete
  const [isPollingForResults, setIsPollingForResults] = useState(false);
  const pollingAssessmentIdRef = useRef<string | null>(null);
  const pollingTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const pollingAttemptsRef = useRef(0);
  // Keep a copy of the draft so we can restore the resume prompt on poll timeout
  const pollingDraftRef = useRef<{ assessmentId: string; currentStep: number; assessmentData: AssessmentData } | null>(null);

  const isPremiumUser = user?.isPremium || false;

  // WHICH FLOW, as opposed to what the viewer bought. Every tier-shaped decision
  // on this page reads this; isPremiumUser above stays the answer to "is this a
  // self-paying premium account", and nothing below asks that question.
  //
  // BELT-AND-BRACES, and it changes nothing today. An org student already
  // arrives with isPremiumUser true: auth.routes.ts sets `user.isPremium = true`
  // on the response for anyone holding an organization_members row with role
  // 'student'. The decoration is correct and this does not doubt it — the two
  // halves of this expression are true together for every caller alive.
  //
  // It exists because that decoration is exactly what the server has already
  // decided not to rely on for this population. quiz.routes.ts:86-98 records
  // that a school student's users.isPremium COLUMN is false — the true is
  // response-only — and resolves quiz tier from isSchoolUser instead, expressly
  // declining to fix it by flipping the column. Anyone who applies that same
  // reasoning to the decoration removes the only signal this page had that a
  // school student is on the premium flow, and every failure that follows is
  // silent: a 7-step assessment, no RIASEC, no CVQ. It used to be worse — a
  // wrong answer here also redirected the student to /tier-selection, offering
  // to sell a licence their school had already bought — but that redirect is
  // gone now that free accounts may take the assessment, so the cost of a miss
  // is a wrong FLOW rather than an ejection from the page.
  // Membership is the durable fact, and is now read alongside the flag.
  //
  // `=== true`, not truthiness, because isOrgStudent is three-state (15203ec):
  // undefined while auth is unresolved. Unknown falls through to isPremiumUser,
  // which is the free flow for an unidentified caller — still the right
  // direction: it now shows the free step order rather than removing the student
  // from the page, and it self-corrects on the next render.
  const isPremiumFlow = isPremiumUser || isOrgStudent === true;

  // THE TERMINAL SCREENS. Each of the three is rendered INSTEAD of the form by an
  // early return further down, and each is a dead end with nothing to save: the
  // student cannot enter anything on any of them. They are hoisted to here, above
  // the guards, so the guards and the returns read the same booleans instead of
  // restating the conditions — the failure this had was exactly that drift.
  //
  // `=== true` on isOrgStudent, and !availLoading, to match the early returns:
  // isOrgStudent is three-state (undefined while auth is unresolved), and the
  // availLoading spinner returns above both branches, so without those two a
  // student we have not identified yet would be counted as sitting on the lock.
  const showsPollingScreen = isPollingForResults;
  const showsSchoolDataIncomplete =
    isOrgStudent === true && !availLoading && schoolDataIncomplete && hasAvailable && !hasInProgress;
  // Not when the reason is a missing allocation: that has its own screen
  // (showsNoLicence) naming who can fix it.
  const showsCompletionLock =
    isOrgStudent === true && !availLoading && !hasAvailable && !hasInProgress && !licenceMissing;
  // FREE ACCOUNT AT THE CAP. Its own full condition, not a fallthrough from the
  // branch above: the :904 comment on that one records why stating the condition
  // beats relying on branch order, and this screen is the case that would break
  // first if it were reordered. isOrgStudent === false excludes school students
  // (who get the allocation lock, different copy, different remedy) and the
  // undefined window; isFreeCapReached is already false for premium accounts.
  //
  // !hasInProgress for the same reason the allocation lock carries it: a draft
  // started under the cap can still be finished. The server agrees — the
  // generation guard counts assessments OTHER than the one being generated, so
  // an in-flight assessment is never blocked by its own existence.
  const showsFreeCapReached =
    isOrgStudent === false && !availLoading && isFreeCapReached && !hasInProgress;
  // A BUYER'S OWN LICENCES ARE ALL USED. The server refuses the create with
  // 402 NO_LICENCES_AVAILABLE; without this screen the buyer filled in the
  // first step and got a generic error. NOT a link to checkout: a card
  // payment by an already-premium account grants nothing (see Profile.tsx).
  const showsPersonalPoolEmpty =
    !availLoading && personalPoolEmpty && !hasInProgress;
  // A REPORT FOR THIS GRADE ALREADY EXISTS AND WAS CHARGED FOR. Repeating is
  // allowed and costs another licence — and "warns first" was true only of
  // the hook: useAssessmentAvailability computed sameGradeAlreadyCharged "for
  // the warning before a repeat" and no screen ever read it. Seen on
  // production 2026-11-12: a student with a finished report pressed
  // Assessment and was dropped straight into a new one at step 2, which at
  // the end would have spent a second of the school's licences without a
  // word. Since the pool replaced the one-per-student allocation, nothing
  // else stood between a student and the school's whole balance.
  // A warning, not a lock: repeating a year happens. Not shown mid-draft.
  // BLOCKED rather than warned: a school student whose school has not allowed
  // a repeat (owner's decision, 2026-11-12). The create route refuses with
  // REPEAT_NOT_ALLOWED; this is the screen that says so before any answering.
  const showsRepeatBlocked = !availLoading && repeatBlocked && !hasInProgress;
  // NO LICENCE ALLOCATED (owner, 2026-12-08). Nothing under way: the student
  // cannot start, and is told who can fix it. Something under way: they may
  // continue or start over, with a banner saying the report will wait.
  const showsNoLicence = !availLoading && licenceMissing && !hasInProgress && !repeatBlocked;
  const showsRepeatWarning =
    !availLoading && sameGradeAlreadyCharged && !hasInProgress && !repeatAcknowledged && !showsRepeatBlocked &&
    !showsCompletionLock && !showsFreeCapReached && !showsPollingScreen;
  const isOnTerminalScreen =
    showsPollingScreen || showsSchoolDataIncomplete || showsCompletionLock ||
    showsFreeCapReached || showsRepeatWarning || showsRepeatBlocked ||
    showsPersonalPoolEmpty || showsNoLicence;

  // True when the student has started filling in data and hasn't finished yet.
  //
  // isOnTerminalScreen IS LOAD-BEARING, and it is what this condition was missing.
  // currentStep is component state that nothing resets when the page switches to
  // a terminal screen, so `currentStep > 1` outlives the form: on the completion
  // lock in particular it stays at the final step while the screen behind it says
  // the assessment is already finished. Everything downstream is armed off this
  // one boolean, and the visible symptom was the browser's own "Leave site?"
  // dialog on logout from that screen — Header's logout is a plain
  // `window.location.href = "/api/logout"` (Header.tsx:99) that never reaches
  // Guard 4, so beforeunload was the only thing that could have raised it.
  //
  // Asking "is the student looking at the form" rather than "is the step number
  // greater than one" is the fix; the step number is a proxy that was only ever
  // right by accident.
  const isInProgress = currentStep > 1 && !resumePrompt && !isOnTerminalScreen;

  // Guard 1 — hard navigations (refresh, tab-close, address-bar, external link, full-page redirect)
  useEffect(() => {
    if (!isInProgress) return;
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = ""; // triggers the browser's built-in "Leave site?" dialog
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    return () => window.removeEventListener("beforeunload", handleBeforeUnload);
  }, [isInProgress]);

  // Guard 2 — browser back/forward (popstate).
  // We push a sentinel history entry so the first Back press stays on /assessment
  // and fires popstate rather than immediately leaving. On confirmation we step back
  // two entries (sentinel + the original /assessment entry) to reach the real prev page.
  useEffect(() => {
    if (!isInProgress) return;

    // Sentinel: one extra /assessment entry in the history stack
    history.pushState(null, "", window.location.href);

    const handlePopState = () => {
      // Re-push so the URL stays on /assessment while the dialog is open
      history.pushState(null, "", window.location.href);
      if (window.confirm(t("leaveConfirm"))) {
        // Confirmed: remove this guard and jump back past both pushed entries
        window.removeEventListener("popstate", handlePopState);
        history.go(-2);
      }
      // Cancelled: the re-push already keeps us on /assessment — nothing else needed
    };

    window.addEventListener("popstate", handlePopState);
    return () => {
      window.removeEventListener("popstate", handlePopState);
    };
  }, [isInProgress, t]);

  // Guard 3 — SPA header nav buttons.
  // Intentional setLocation("/results…") calls bypass this by using setLocation directly.
  // The logo goes to each person's own home (homePathFor): a signed-in
  // student's is this page, staff go to their dashboard, a guest to "/".
  const logoHref = isAuthenticated ? homePathFor(user?.accountType) : "/";

  const guardedNavigate = useCallback((path: string) => {
    if (!isInProgress || window.confirm(t("leaveConfirm"))) {
      setLocation(path);
    }
  }, [isInProgress, setLocation, t]);

  // Guard 4 — logout (full-page redirect to /api/logout).
  // beforeunload would also catch this, but an explicit prompt gives a clearer UX.
  const guardedLogout = useCallback(() => {
    if (!isInProgress || window.confirm(t("leaveConfirm"))) {
      window.location.href = "/api/logout";
    }
  }, [isInProgress, t]);
  
  // 7 free (Basic, Country, Subjects, Quiz, Interests, Aspirations, Results),
  // 8 premium (… RIASEC, CVQ, Aspirations, Results). Both counts INCLUDE
  // Results, which this page never renders — completion redirects to /results.
  // Before Phase 3 both tiers were hardcoded to 7 and the two 7s disagreed:
  // premium's excluded Results while free's included it, which is how the free
  // progress labels came to be off by one step. See shared/assessmentFlow.ts.
  //
  // Note that COUNTRY IS NOT THE DIFFERENCE between the two counts, and cannot
  // be: it is step 2 of SPINE_STEP_IDS, shared by both tiers, so it contributes
  // one to each. Rendering it read-only for org students changes what is inside
  // the step, never whether the step is counted. The whole of the difference is
  // the fork at step 5 — free has one divergent step (Interests), premium has
  // two (RIASEC, CVQ).
  const totalSteps = totalStepsForTier(isPremiumFlow);

  // The last step that collects input — Aspirations for both tiers, so 6 free
  // and 7 premium. Report generation fires here, so a reload at this step means
  // "generation may be in flight" (poll) rather than "resume the form".
  // This was a module-level constant of 7, correct for premium and wrong for
  // free the moment free's last step became 6.
  const finalGenerationStep = finalInputStep(isPremiumFlow);

  // Lazy initialiser so an org student's country/curriculum are present in the
  // FIRST render rather than arriving in an effect. CountryStep seeds its
  // <Select> from `data` once, at mount (CountryStep.tsx), so a value that lands
  // after that mount would leave the control looking empty. Country is now step
  // 2 and the demographics smart-skip jumps straight to it, which makes that
  // window much tighter than it was at step 3.
  //
  // This only wins when `user` is already resolved at mount (the common case —
  // useAuth reads a react-query cache). CountryStep also syncs on prop change,
  // which covers the slower path; the two together are what make it reliable.
  /**
   * Did the smart skip jump this student past step 1 entirely?
   *
   * Only used to decide where the school-consent notice is rendered. A
   * fully-prefilled school student never sees DemographicsStep, so without this
   * they would be told nothing at all — which is the one thing position 2 rules
   * out. Not persisted: it only has to survive the current render pass.
   */
  const [demographicsSkipped, setDemographicsSkipped] = useState(false);

  const [assessmentData, setAssessmentData] = useState<AssessmentData>(() => ({
    name: "",
    age: null,
    grade: "",
    gender: "",
    consentGiven: false,
    favoriteSubjects: [],
    prioritySubjects: [],
    interests: [],
    riasecResponses: {},
    cvqResponses: {},
    countryId: (user as any)?.organizationCountryId || (user as any)?.childCountryId || "",
    curriculum: (user as any)?.organizationCurriculum || (user as any)?.childCurriculum || "",
    careerAspirations: [],
    strengths: [],
  }));

  // WHICH draft to resume, when the profile's history named one.
  //
  // Profile renders a Continue button per in-progress row and puts that row's id
  // in the link. Without this the page resumes the NEWEST draft regardless, so
  // the button on the older row silently opened the other assessment — the same
  // "asked for X, got the latest" shape as the per-grade report links (Bug #12).
  //
  // Read once from the mount URL: nothing on this page rewrites the query
  // string, and re-reading per render would make the effects below depend on an
  // unstable value.
  const requestedResumeId = useMemo(
    () => new URLSearchParams(window.location.search).get("assessmentId"),
    [],
  );

  // Guest mode is driven by `?guest=true` (set by the Landing CTAs). Gated on
  // !isAuthenticated so an authenticated visitor arriving with the param is
  // treated as the account they are signed into rather than as a guest — their
  // work belongs to that account, and a guest row would strand it under a token.
  //
  // `isGuest` used to carry a second job: suppressing the non-premium redirect
  // to /tier-selection. That redirect is gone (free accounts may take the
  // assessment, capped at FREE_ASSESSMENT_CAP), so this flag no longer decides
  // who may be on the page — only how their work is attributed.
  // A school administrator does not sit the assessment — they manage the
  // roster. The server refuses the create (SCHOOL_ADMIN_NO_ASSESSMENT); this
  // keeps them from filling in a form that would end in that refusal.
  const isSchoolAdmin = user?.accountType === 'org_admin';
  useEffect(() => {
    if (!isLoading && isSchoolAdmin) setLocation("/admin/organizations", { replace: true });
  }, [isLoading, isSchoolAdmin]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (isLoading) return;
    const params = new URLSearchParams(window.location.search);
    setIsGuest(params.get("guest") === "true" && !isAuthenticated);
  }, [isLoading, isAuthenticated]);

  // On mount (after auth resolves): check sessionStorage for a saved draft.
  // If the draft is at the final generation step (6 free / 7 premium) we first silently check
  // whether recommendations already exist.  If they do we redirect immediately;
  // if they don't we show a polling "Generating…" screen rather than the resume
  // prompt, because the POST /api/recommendations/generate call was likely still
  // in-flight when the page was reloaded.
  useEffect(() => {
    if (isLoading) return;
    try {
      // Evict pre-Phase-3 drafts BEFORE reading, so the first mount after deploy
      // cannot resume one. Their step numbers refer to the old free order.
      for (const legacyKey of LEGACY_DRAFT_KEYS) {
        try { sessionStorage.removeItem(legacyKey); } catch {}
      }

      const raw = sessionStorage.getItem(DRAFT_KEY);
      if (!raw) return;
      const draft = JSON.parse(raw) as { assessmentId: string; currentStep: number; assessmentData: AssessmentData };
      if (!draft.assessmentId || typeof draft.currentStep !== "number" || draft.currentStep <= 1) return;
      // An explicit ?assessmentId= names the row to resume. When the draft in
      // sessionStorage is a different one it does not win — fall through to the
      // server check, which fetches the row that was actually asked for.
      if (requestedResumeId && draft.assessmentId !== requestedResumeId) return;

      if (draft.currentStep >= finalGenerationStep) {
        // Async path: check if recommendations are already there
        const checkAndRoute = async () => {
          try {
            const { apiRequest } = await import("@/lib/queryClient");
            const res = await apiRequest("GET", `/api/recommendations?assessmentId=${draft.assessmentId}`);
            const recs = await res.json();
            if (Array.isArray(recs) && recs.length > 0) {
              // Generation already completed — redirect straight to results
              try { sessionStorage.removeItem(DRAFT_KEY); } catch {}
              setLocation("/results?assessmentId=" + draft.assessmentId);
            } else {
              // No results yet — start polling (generation may still be running)
              pollingAssessmentIdRef.current = draft.assessmentId;
              pollingDraftRef.current = draft;
              pollingAttemptsRef.current = 0;
              setIsPollingForResults(true);
            }
          } catch {
            // Network error — fall back to resume prompt so student isn't stuck
            setResumePrompt(draft);
          }
        };
        checkAndRoute();
      } else {
        // Normal resume path — generation hasn't started yet
        setResumePrompt(draft);
      }
    } catch {
      try { sessionStorage.removeItem(DRAFT_KEY); } catch {}
    }
  }, [isLoading, requestedResumeId]); // eslint-disable-line react-hooks/exhaustive-deps

  // Polling effect: fires every POLL_INTERVAL_MS while isPollingForResults is true.
  // Clears itself and redirects when recommendations appear, or falls back to the
  // resume prompt after MAX_POLL_ATTEMPTS attempts (~30 s).
  useEffect(() => {
    if (!isPollingForResults) return;
    const aid = pollingAssessmentIdRef.current;
    if (!aid) return;

    const poll = async () => {
      pollingAttemptsRef.current += 1;
      try {
        const { apiRequest } = await import("@/lib/queryClient");
        const res = await apiRequest("GET", `/api/recommendations?assessmentId=${aid}`);
        const recs = await res.json();
        if (Array.isArray(recs) && recs.length > 0) {
          if (pollingTimerRef.current) clearInterval(pollingTimerRef.current);
          try { sessionStorage.removeItem(DRAFT_KEY); } catch {}
          setIsPollingForResults(false);
          setLocation("/results?assessmentId=" + aid);
          return;
        }
      } catch {
        // ignore transient errors, keep polling
      }

      if (pollingAttemptsRef.current >= MAX_POLL_ATTEMPTS) {
        if (pollingTimerRef.current) clearInterval(pollingTimerRef.current);
        setIsPollingForResults(false);
        // Restore resume prompt so the student can continue from where they were
        if (pollingDraftRef.current) {
          setResumePrompt(pollingDraftRef.current);
        }
      }
    };

    // Run immediately then repeat
    poll();
    pollingTimerRef.current = setInterval(poll, POLL_INTERVAL_MS);

    return () => {
      if (pollingTimerRef.current) clearInterval(pollingTimerRef.current);
    };
  }, [isPollingForResults]); // eslint-disable-line react-hooks/exhaustive-deps

  // Cross-device resume: check the backend for an in-progress assessment.
  // Only runs for authenticated users when sessionStorage has no draft
  // (sessionStorage takes priority as it also holds richer RIASEC/CVQ raw drafts).
  useEffect(() => {
    if (isLoading || !isAuthenticated || apiResumeChecked) return;

    setApiResumeChecked(true);

    // sessionStorage draft takes priority (it also holds the richer RIASEC/CVQ
    // raw drafts) — but only when it is the draft we were asked for. A request
    // to resume a specific row has to reach the server check even with a draft
    // in hand, or it resumes the wrong assessment.
    const storedId = storedDraftAssessmentId();
    if (storedId && (!requestedResumeId || storedId === requestedResumeId)) return;

    const checkServerDraft = async () => {
      try {
        const { apiRequest } = await import("@/lib/queryClient");
        // apiRequest throws on non-OK responses, so no need for a res.ok guard
        const res = await apiRequest("GET", "/api/assessments/my");
        const allAssessments: AssessmentRecord[] = await res.json();

        // The row the profile named, or — with no id — the most recent
        // in-progress one (the array is already ordered by createdAt desc).
        // The rule is shared with the profile's per-row Continue button, so the
        // button offered and the row resumed cannot drift apart again.
        const inProgress = pickDraftToResume(allAssessments, requestedResumeId);
        // No in-progress assessment to resume. The locked-state UI (rendered below)
        // explains a consumed allocation — we no longer redirect to the report on mount.
        if (!inProgress) return;

        // personalityTraits is deliberately NOT hydrated. The free flow no longer
        // has a PersonalityStep, so nothing would render it. Rows written before
        // Phase 3 still hold the value in the DB and are still displayed on the
        // report (Results.tsx / ResultsPrint.tsx render it when non-empty) —
        // this page just stops carrying it through the form.

        // Map backend assessment fields to the AssessmentData shape.
        // Raw RIASEC/CVQ item responses are not persisted (only computed scores are
        // stored as riasecScores/cvqScores), so those fields start empty. Steps that
        // were already completed before the save don't need to be re-submitted.
        const hydratedData: AssessmentData = {
          name: inProgress.name ?? "",
          age: inProgress.age ?? null,
          grade: inProgress.grade ?? "",
          gender: inProgress.gender ?? "",
          consentGiven: true,
          favoriteSubjects: inProgress.favoriteSubjects ?? [],
          prioritySubjects: inProgress.prioritySubjects ?? [],
          interests: inProgress.interests ?? [],
          riasecResponses: {},
          cvqResponses: {},
          countryId: inProgress.countryId ?? "",
          curriculum: (inProgress as any).curriculum ?? "",
          careerAspirations: inProgress.careerAspirations ?? [],
          strengths: inProgress.strengths ?? [],
        };

        // WHERE TO RESUME — the server-side half of the Phase 3 renumbering.
        //
        // Versioning DRAFT_KEY discards stale sessionStorage drafts, but this
        // path reads assessments.currentStep, a DATABASE column: it survives the
        // session, the browser and the device, and every free assessment in
        // flight at deploy time holds a number in the OLD free order (where 3
        // was Interests and 5 was Country). Trusting it would resume a student
        // into a step whose prerequisites were never collected.
        //
        // For FREE we therefore ignore the stored number entirely and derive the
        // step from the data actually present, which is correct under either
        // numbering. PREMIUM's order is unchanged by Phase 3, so its stored
        // currentStep stays valid and is used as-is.
        // A guest is never asked for name, age or gender, so the resume rule
        // must know which population this is or it would find them missing and
        // return step 1 for ever. `isAuthenticated` is the honest source here:
        // the assessment row's own userId is not reliably on the client copy.
        const resumeStep = isPremiumFlow
          ? inProgress.currentStep
          : deriveFreeResumeStep(inProgress, !isAuthenticated);

        setResumePrompt({
          assessmentId: inProgress.id,
          currentStep: resumeStep,
          assessmentData: hydratedData,
        });
      } catch (err) {
        // Non-fatal — student can always start fresh
        console.error("Server draft check failed:", err);
      }
    };

    checkServerDraft();
  }, [isLoading, isAuthenticated, apiResumeChecked, isPremiumFlow, requestedResumeId]);

  // Persist draft to sessionStorage whenever assessmentId / step / data changes
  // Guards: only save once an assessment has been created (assessmentId set) and past step 1
  useEffect(() => {
    if (!assessmentId || currentStep <= 1) return;
    try {
      sessionStorage.setItem(DRAFT_KEY, JSON.stringify({ assessmentId, currentStep, assessmentData }));
    } catch {}
  }, [assessmentId, currentStep, assessmentData]);

  // NO ROUTING GUARD HERE, DELIBERATELY. This used to redirect an authenticated
  // non-premium, non-guest viewer to /tier-selection. Free accounts may now take
  // the assessment, capped at FREE_ASSESSMENT_CAP completions, so the redirect is
  // gone rather than rewritten.
  //
  // It was wrong in every context it fired — after signup, after a password
  // reset, after login — and the password-reset case is the one that shows why:
  // a user who had just recovered their account was answered with a pricing
  // page. A cap is not a paywall, and the difference is what the user is shown
  // when they reach it. That is showsFreeCapReached above, which renders a
  // terminal screen pointing at the reports they already have.
  //
  // The free-tier ceiling is NOT enforced from here. Client-side routing is not
  // a control: the authoritative guards are the create check in
  // assessment.routes.ts and the generation check in recommendations.routes.ts.

  // Smart skip logic: Auto-populate demographics and skip to Subjects if all fields pre-filled
  useEffect(() => {
    if (!user || currentStep !== 1) return;

    const predefinedGrade = (user as any)?.predefinedGrade;
    const predefinedName = (user as any)?.predefinedName;
    const predefinedAge = (user as any)?.predefinedAge;
    const predefinedGender = (user as any)?.predefinedGender;

    // Check if all demographics fields are pre-filled for org student (explicit null/undefined checks to handle age=0)
    const allFieldsPreFilled = 
      predefinedGrade && 
      predefinedName && 
      predefinedAge !== null && predefinedAge !== undefined && 
      predefinedGender;

    if (allFieldsPreFilled && !assessmentData.name) {
      // Remembered because the consent notice has to reach a student who never
      // sees step 1. The skip below jumps straight past DemographicsStep, which
      // is where the notice otherwise lives.
      setDemographicsSkipped(true);
      // Auto-populate demographics data
      setAssessmentData((prev) => ({
        ...prev,
        name: predefinedName,
        age: predefinedAge,
        grade: predefinedGrade,
        gender: predefinedGender,
        // The `consentGiven: true // Institutional consent` that used to sit
        // here is gone. It existed to satisfy a canProceed that required a tick
        // from a student who was never asked for one; DemographicsStep no longer
        // asks a school student, and consentGiven was never persisted anywhere,
        // so nothing downstream reads it. The student is TOLD instead — see the
        // SchoolConsentNotice rendered at step 2 when this skip fires.
      }));

      // Skip to step 2 — Country since the Country/Subjects swap — after the
      // state update. The org's country/curriculum are already seeded into
      // assessmentData (lazy initialiser + effect above), so CountryStep opens
      // pre-filled rather than blank.
      setTimeout(() => setCurrentStep(2), 0);
    }
  }, [user, currentStep, assessmentData.name]);

  // Country/curriculum auto-populate: pre-fill from the org, or a
  // parent-registers account's child profile, when either defines them.
  // The lazy initialiser above already covers the case where `user` is resolved
  // at mount; this is the catch-up path for when it resolves later.
  // Only populates when not already set, so it respects a student's own override
  // and a resumed draft.
  useEffect(() => {
    if (!user) return;

    const predefinedCountryId = (user as any)?.organizationCountryId || (user as any)?.childCountryId;
    const predefinedCurriculum = (user as any)?.organizationCurriculum || (user as any)?.childCurriculum;

    setAssessmentData((prev) => {
      const next = { ...prev };
      let changed = false;
      if (predefinedCountryId && !prev.countryId) {
        next.countryId = predefinedCountryId;
        changed = true;
      }
      // Curriculum only rides along with the org's own country: a curriculum
      // belongs to a country, so pairing the org's curriculum with a country the
      // student picked themselves would offer a curriculum that country has not
      // got, and CountryStep's `canProceed` would never be satisfiable.
      if (
        predefinedCurriculum &&
        !prev.curriculum &&
        (next.countryId === predefinedCountryId)
      ) {
        next.curriculum = predefinedCurriculum;
        changed = true;
      }
      return changed ? next : prev;
    });
  }, [user, assessmentData.countryId, assessmentData.curriculum]);

  // Auto-save: Save progress whenever assessment data changes (for authenticated users)
  useEffect(() => {
    if (!isAuthenticated || !assessmentId || currentStep <= 1) {
      return; // Don't auto-save on first step or before assessment is created
    }

    const timeoutId = setTimeout(async () => {
      try {
        const { apiRequest } = await import("@/lib/queryClient");
        
        // Map frontend fields to backend schema
        const backendData: any = {
          name: assessmentData.name,
          age: assessmentData.age,
          grade: assessmentData.grade,
          gender: assessmentData.gender,
          favoriteSubjects: assessmentData.favoriteSubjects,
          prioritySubjects: assessmentData.prioritySubjects || [],
          interests: assessmentData.interests,
          countryId: assessmentData.countryId,
          // The quiz filters its question pool on {countryId, grade, curriculum}
          // (server/routes/quiz.routes.ts). Omitting curriculum here left the
          // column NULL for every assessment, so the curriculum-scoped query was
          // always skipped in favour of the grade+country fallback.
          curriculum: assessmentData.curriculum || null,
          careerAspirations: assessmentData.careerAspirations || [],
          strengths: assessmentData.strengths || [],
          currentStep,
        };
        
        // No personalityTraits: the free PersonalityStep was removed in Phase 3.
        // Leaving this in would PATCH an empty array over whatever the column
        // held, and the generation gate used to reject exactly that value.
        
        // Include premium assessment scores if available. isPremiumFlow: these
        // responses exist only because the premium branches rendered RIASEC and
        // CVQ, so the test that decides whether to send them has to be the test
        // that decided to collect them. The length checks already make this a
        // no-op for a free student, whose objects are empty.
        if (isPremiumFlow) {
          if (Object.keys(assessmentData.riasecResponses).length > 0) {
            backendData.riasecResponses = assessmentData.riasecResponses;
          }
          if (Object.keys(assessmentData.cvqResponses).length > 0) {
            backendData.cvqResponses = assessmentData.cvqResponses;
          }
        }
        
        // Silently auto-save in background. The response is read for one reason:
        // this PATCH can be the one that discards a stale quiz, and it is easy to
        // miss that it is a second call site. A student who edits their subjects
        // and waits two seconds before pressing Next gets the deletion HERE, and
        // handleNext's later PATCH then reports nothing — the subjects already
        // match by then. Dropping this response would lose the notice for exactly
        // the students who paused to think.
        const autoSaveRes = await apiRequest("PATCH", `/api/assessments/${assessmentId}`, backendData);
        const autoSaved = await autoSaveRes.json().catch(() => null);
        if (autoSaved?.quizDiscarded) setQuizDiscarded(true);
      } catch (error) {
        // Silently fail - don't disturb user with auto-save errors
        console.error("Auto-save failed:", error);
      }
    }, 2000); // Debounce: save 2 seconds after last change

    return () => clearTimeout(timeoutId);
  }, [assessmentData, assessmentId, currentStep, isAuthenticated, isPremiumFlow]);

  const updateAssessmentData = (field: string, value: any) => {
    setAssessmentData((prev) => ({ ...prev, [field]: value }));
  };

  const handleResume = () => {
    if (!resumePrompt) return;
    setAssessmentId(resumePrompt.assessmentId);
    setCurrentStep(resumePrompt.currentStep);

    // Merge RIASEC and CVQ drafts from their own sessionStorage keys into parent state
    // so that step 5 (RIASEC) and step 6 (CVQ) re-render with the correct data even
    // when the main draft's cvqResponses/riasecResponses are empty (mid-step refresh).
    let merged = { ...resumePrompt.assessmentData };

    // CVQ: raw item responses (Record<string, number>) match assessmentData.cvqResponses type
    if (Object.keys(merged.cvqResponses).length === 0) {
      try {
        const cvqRaw = sessionStorage.getItem("cvq_draft");
        if (cvqRaw) merged = { ...merged, cvqResponses: JSON.parse(cvqRaw) };
      } catch {}
    }

    // RIASEC: raw item responses are in riasec_draft; computed scores live in
    // assessmentData.riasecResponses (set after handleRiasecComplete).
    // If scores are absent (mid-step refresh at step 5), store the raw draft so
    // the final Aspirations save has the best available data while RiasecStep
    // self-restores its UI from riasec_draft independently.
    if (Object.keys(merged.riasecResponses).length === 0) {
      try {
        const riasecRaw = sessionStorage.getItem("riasec_draft");
        if (riasecRaw) merged = { ...merged, riasecResponses: JSON.parse(riasecRaw) };
      } catch {}
    }

    setAssessmentData(merged);
    setResumePrompt(null);
  };

  const handleStartFresh = () => {
    try { sessionStorage.removeItem(DRAFT_KEY); } catch {}
    try { sessionStorage.removeItem("riasec_draft"); } catch {}
    try { sessionStorage.removeItem("cvq_draft"); } catch {}
    // "START OVER" WAS A TRAP FOR A SCHOOL STUDENT ON AN ALLOWED REPEAT.
    // Starting over abandons the row and the form creates a new one before
    // the quiz. But starting the repeat spent the school's one permission,
    // so that create is refused (403 REPEAT_NOT_ALLOWED) and the student
    // sat on the subjects step unable to go on. Seen on production
    // 2026-11-14. For them the answers start over and the ATTEMPT is kept:
    // the form writes into the row they already have.
    if (repeatBlocked && resumePrompt) setAssessmentId(resumePrompt.assessmentId);
    setResumePrompt(null);
  };

  // The home page asks "continue or start over" and sends the answer here
  // (?resume=continue|fresh), so the student is not asked twice. Acted on
  // ONCE, only for the row that was named, through the prompt's own handlers.
  const resumeIntentDone = useRef(false);
  useEffect(() => {
    if (!resumePrompt || resumeIntentDone.current) return;
    const intent = new URLSearchParams(window.location.search).get("resume");
    if (intent !== "continue" && intent !== "fresh") return;
    if (requestedResumeId && resumePrompt.assessmentId !== requestedResumeId) return;
    resumeIntentDone.current = true;
    if (intent === "continue") handleResume(); else handleStartFresh();
  }, [resumePrompt]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * Fields a step may hand to handleNext directly instead of routing them
   * through assessmentData first.
   *
   * WHY THIS EXISTS. A step that writes state and advances in the SAME event
   * handler cannot be saved correctly from state: onUpdate queues a React
   * update, and the handleNext already running keeps the assessmentData binding
   * captured by the render that created it. Awaiting inside handleNext does not
   * help — a re-render builds a NEW handleNext with a fresh closure, while the
   * executing one keeps the old one. So the value is written, and the save that
   * fires microseconds later still sends the previous value.
   *
   * That is not hypothetical: SubjectsStep's exactly-three shortcut
   * (SubjectsStep.tsx:119-125) did precisely this, and every free-tier student
   * who picked three subjects got a 6-question quiz instead of 12 — the priority
   * bonus applied to nothing, because prioritySubjects reached the server as [].
   * See docs/quiz-priority-subjects-shortfall-recon.md.
   *
   * WHY A WHITELIST AND NOT Object.assign. Six step components wire
   * `onClick={onNext}` directly (AspirationsStep, PersonalityStep,
   * InterestsStep, CountryStep, DemographicsStep, and SubjectsStep's prioritize
   * screen), so React hands handleNext a synthetic MouseEvent as its first
   * argument. Their `onNext: () => void` prop type erases that parameter, so
   * TypeScript cannot catch it and the event arrives at runtime regardless.
   * Spreading it over assessmentData would splatter DOM properties into the
   * request body. Picking named keys makes a stray event contribute nothing, so
   * a field added here is safe by construction rather than by the caller
   * remembering.
   *
   * THE TWO ENTRIES ARE NOT BOTH BUG FIXES. prioritySubjects was the live defect.
   * cvqResponses is hardening: CVQStep has the identical write-then-advance shape
   * (CVQStep.tsx:150-152) but was inert, because handleNext only SAVES at step 3
   * and at the final Aspirations step, and CVQ renders at step 6 of a premium
   * flow whose last step is 7. That containment is a property of the current step
   * numbering, not a rule — and the premium step count already changed once when
   * results was dropped as a step. Passing the override costs nothing and stops
   * the safety of that file depending on an arithmetic coincidence two files away.
   */
  const OVERRIDABLE_NEXT_FIELDS = ["prioritySubjects", "cvqResponses"] as const;
  type NextOverride = Partial<Pick<AssessmentData, (typeof OVERRIDABLE_NEXT_FIELDS)[number]>>;

  const handleNext = async (override?: NextOverride) => {
    // Re-entry guard: prevent double-submission while generation is in progress
    if (isGenerating) return;

    // Merge the override over state, taking ONLY whitelisted keys — see above for
    // why an unfiltered spread is unsafe here. `override` is whatever the caller
    // passed, which for six of the seven step components is a MouseEvent.
    const stepData: AssessmentData = { ...assessmentData };
    if (override && typeof override === "object") {
      for (const field of OVERRIDABLE_NEXT_FIELDS) {
        const value = (override as Record<string, unknown>)[field];
        if (value !== undefined) {
          (stepData as unknown as Record<string, unknown>)[field] = value;
        }
      }
    }

    // The same-grade warning, where the grade is chosen. Individuals only:
    // chargedGrades is empty for anyone whose grade comes from a record.
    if (currentStep === 1 && chargedGrades.length > 0) {
      const g = toCanonicalGrade(stepData.grade);
      if (g && chargedGrades.includes(g) && confirmedRepeatGradeRef.current !== g) {
        setSameGradePrompt(true);
        return;
      }
    }

    // Save after Subjects (step 3), before Quiz (step 4) — BOTH TIERS.
    // The save exists because QuizStep needs a persisted assessmentId to call
    // /api/assessments/:id/quiz/generate, and because that endpoint reads
    // countryId + curriculum + favoriteSubjects off the stored row. Step 3 is
    // the first point at which all three are in hand, whichever order the two
    // steps before it run in.
    //
    // The literal 3 means "the step before the Quiz". Quiz is step 4 of the
    // shared spine for both tiers, so it holds across the Country/Subjects swap
    // — this is the one step number still written out rather than derived.
    const needsSaveBeforeQuiz = currentStep === 3;

    // Aspirations is the last input step for both tiers (L3) — 6 free, 7 premium.
    // Report generation fires from here for BOTH tiers now; free used to
    // generate from handleQuizComplete, which no longer exists.
    const isAspirationsStep = currentStep === finalGenerationStep;

    if (needsSaveBeforeQuiz || isAspirationsStep) {
      // Show loading state from the very start of the pipeline (save + generate)
      if (isAspirationsStep) setIsGenerating(true);

      try {
        const { apiRequest, queryClient } = await import("@/lib/queryClient");
        
        // Map frontend fields to backend schema.
        //
        // READS stepData, NOT assessmentData: this is the save that carries a
        // step's own write when that step advanced in the same handler, and
        // assessmentData is a render behind at that moment. For every step that
        // does not pass an override the two are identical.
        const backendData: any = {
          name: stepData.name,
          age: stepData.age,
          grade: stepData.grade,
          gender: stepData.gender,
          favoriteSubjects: stepData.favoriteSubjects,
          prioritySubjects: stepData.prioritySubjects || [],
          interests: stepData.interests,
          countryId: stepData.countryId,
          // Must be in THIS payload specifically: it is the save that fires
          // before the quiz, so it is what quiz/generate reads the curriculum
          // from. The debounced auto-save may not have flushed yet.
          curriculum: stepData.curriculum || null,
          careerAspirations: stepData.careerAspirations || [],
          strengths: stepData.strengths || [],
        };
        
        // No personalityTraits — see the auto-save effect above.
        
        // Include RIASEC scores if premium user completed RIASEC assessment
        if (isPremiumFlow && Object.keys(stepData.riasecResponses).length > 0) {
          backendData.riasecResponses = stepData.riasecResponses;
        }

        // Include CVQ responses if premium user completed CVQ assessment
        if (isPremiumFlow && Object.keys(stepData.cvqResponses).length > 0) {
          backendData.cvqResponses = stepData.cvqResponses;
        }
        
        // Clear any previous inline error before retrying
        if (isAspirationsStep) setAspirationsError(null);

        // Save assessment — distinct error handling so the user gets the right message
        let assessment;
        try {
          if (assessmentId) {
            // Update existing assessment
            const response = await apiRequest("PATCH", `/api/assessments/${assessmentId}`, backendData);
            assessment = await response.json();
            if (assessment?.quizDiscarded) setQuizDiscarded(true);
          } else {
            // Create new assessment (guest token is now stored in httpOnly cookie automatically)
            //
            // THE ROW IS BORN AT THE STEP THE STUDENT IS ABOUT TO SEE. Without
            // this it was stored at the column default, 1, and only the
            // debounced auto-save two seconds later wrote the real step. A row
            // at step 1 is not resumable (isResumableDraft, hasInProgress), so
            // a tab closed inside that window left an assessment nobody could
            // return to. For a school student on an allowed REPEAT that was a
            // lock-out: creating the row spends the one permission, and
            // /assessment then showed "ask your school" over an assessment
            // they had already started. Seen on production 2026-11-14.
            if (!isAspirationsStep) backendData.currentStep = currentStep + 1;
            {
              const g = toCanonicalGrade(stepData.grade);
              if (g && confirmedRepeatGradeRef.current === g) backendData.confirmRepeat = true;
            }
            const response = await apiRequest("POST", "/api/assessments", backendData);
            assessment = await response.json();
          }
        } catch (saveError) {
          const { serverErrorCode } = await import("@/lib/queryClient");
          if (!assessmentId && serverErrorCode(saveError) === "SAME_GRADE_REPEAT") {
            setSameGradePrompt(true);
            return;
          }
          console.error("Error saving assessment:", saveError);
          const msg = t("errors.saveFailedDesc");
          if (isAspirationsStep) {
            setAspirationsError(msg);
          } else {
            toast({ title: t("errors.saveFailed"), description: msg, variant: "destructive" });
          }
          return; // stop here; finally will clear isGenerating
        }
        
        // Set assessmentId immediately after save
        setAssessmentId(assessment.id);
        
        if (isAspirationsStep) {
          // Generate recommendations and redirect — one path for both tiers.
          try {
            await apiRequest("POST", `/api/recommendations/generate/${assessment.id}`, {});
            try { sessionStorage.removeItem(DRAFT_KEY); } catch {}
            // Completion consumes the org_student's allocation — refresh the cached
            // assessments list so availability (header link, "Start New Assessment")
            // reflects 0 immediately rather than after the 5-min staleTime.
            queryClient.invalidateQueries({ queryKey: ["/api/assessments/my"] });
            setLocation("/results?assessmentId=" + assessment.id);
          } catch (genError) {
            console.error("Error generating recommendations:", genError);
            const { serverErrorCode } = await import("@/lib/queryClient");
            setAspirationsError(
              serverErrorCode(genError) === "NO_LICENCE_ALLOCATED"
                ? t("noLicence.reportWaits")
                : t("errors.generateFailedDesc"),
            );
          }
        } else {
          // Advance to quiz step - React batches state updates so assessmentId will be available
          setCurrentStep((prev) => prev + 1);
        }
      } finally {
        // Always clear loading state when the full pipeline finishes (success, save error, or generate error)
        if (isAspirationsStep) setIsGenerating(false);
      }
    } else {
      // For all other steps: Just advance
      setCurrentStep((prev) => prev + 1);
    }
  };

  // handleQuizComplete is gone. The quiz is now step 4 of the shared spine for
  // both tiers, i.e. mid-flow, so finishing it just advances to step 5. Free's
  // report generation moved to the Aspirations branch of handleNext, alongside
  // premium's — one generation call site instead of two.
  //
  // This also closed a double-generation surface: QuizStep calls onComplete from
  // four paths (already-completed auto-advance, submit success, the
  // QUIZ_ALREADY_SUBMITTED recovery, and the two skip buttons), and each of them
  // used to be able to fire a free generation.

  // Save RIASEC scores immediately to the backend and advance to CVQ (step 6)
  // We cannot rely on auto-save or state settling before the final Aspirations save,
  // because React state updates are async and the closure at step 7 could miss the data.
  const handleRiasecComplete = async (scores: RiasecScores) => {
    updateAssessmentData("riasecResponses", scores);

    if (!assessmentId) {
      console.error("No assessmentId when RIASEC completed — cannot save scores");
      setCurrentStep(6);
      return;
    }

    try {
      const { apiRequest } = await import("@/lib/queryClient");
      await apiRequest("PATCH", `/api/assessments/${assessmentId}`, {
        riasecResponses: scores,
      });
    } catch (error) {
      // Non-fatal: RIASEC data is still in local state and will be included in the
      // final Aspirations save (step 7).  Log for debugging but don't block the user.
      console.error("Failed to save RIASEC scores immediately, will retry at step 7:", error);
    }

    setCurrentStep(6);
  };

  const handleBack = () => {
    if (currentStep > 1) {
      setCurrentStep((prev) => prev - 1);
    }
  };

  const handleSaveAndLogin = () => {
    // The "pendingAssessment" sessionStorage write that used to live here is
    // gone: nothing in the codebase ever read that key, and it stored a bare
    // currentStep — a third encoding of the step order, which Phase 3 would have
    // silently invalidated along with the other two. Progress is preserved by
    // DRAFT_KEY (sessionStorage) and by assessments.currentStep (the server),
    // both of which survive this navigation either way.
    //
    // /register/parent, not /api/login: the free tier is retired
    // (docs/free-tier-retirement-recon.md §2), so "create an account" no
    // longer means a plain sign-in/local-register page — it means the
    // parent-registers flow. setLocation, not a full-page redirect: this is
    // a client route, and RegisterParent.tsx's own onSuccess already calls
    // claimGuestAssessments() before navigating to Checkout — nothing here
    // needs to duplicate that call (see Results.tsx's handleSignUp).
    setLocation("/register/parent");
  };

  if (isLoading || isSchoolAdmin) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <GraduationCap className="w-16 h-16 text-primary mx-auto mb-4 animate-pulse" />
          <p className="text-lg text-muted-foreground">{t("loading")}</p>
        </div>
      </div>
    );
  }

  // Shown when the page is reloaded mid-generation: poll until results arrive.
  if (showsPollingScreen) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-primary/5 via-background to-accent/5">
        <div className="text-center space-y-6 px-4 max-w-md mx-auto">
          <div className="inline-flex items-center justify-center w-20 h-20 rounded-full bg-primary/10 mb-2">
            <GraduationCap className="w-10 h-10 text-primary animate-pulse" />
          </div>
          <div className="space-y-2">
            <h2 className="text-2xl font-bold">{t("polling.title")}</h2>
            <p className="text-muted-foreground font-body">{t("polling.subtitle")}</p>
          </div>
          <Loader2 className="w-8 h-8 animate-spin text-primary mx-auto" />
          <p className="text-sm text-muted-foreground font-body">{t("polling.hint")}</p>
        </div>
      </div>
    );
  }

  // Org_student availability still loading: show the spinner rather than briefly
  // flashing the form (or the lock) before we know which to render.
  if (isOrgStudent && availLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center">
        <div className="text-center">
          <GraduationCap className="w-16 h-16 text-primary mx-auto mb-4 animate-pulse" />
          <p className="text-lg text-muted-foreground">{t("loading")}</p>
        </div>
      </div>
    );
  }

  // BLOCKED: org_student whose school has not recorded something the assessment
  // cannot proceed without — today that is only their date of birth, which the
  // server derives their age from.
  //
  // Placed HERE, at the entry point, rather than left to the server's
  // fail-closed guard, because that guard is at assessment CREATE and create
  // happens at step 3 (handleNext, "save after Subjects, before Quiz"). The
  // demographics step is step 1. Without this branch the student reaches a
  // locked, empty, required age field with a dead Next button and no back
  // button, three steps before the server would have told them what was wrong.
  //
  // Deliberately NOT applied to a student with an assessment already in
  // progress. Their age was written at create, from the rules that applied then,
  // and it is anchored to that row; blocking them here would strand them
  // mid-flow with a report they can no longer finish, which is a worse dead end
  // than the one this exists to prevent. A school that removes a DOB after a
  // student has started does not invalidate what was already derived.
  //
  // No mention of an error anywhere in the copy: nothing the student did is
  // wrong, and this screen's only job is to say what is missing and who fixes it.
  //
  // hasAvailable IS LOAD-BEARING — do not simplify it out. It looks redundant
  // next to the branch below, which already handles a student with no
  // allocation, and it is not: without it this branch catches a student who has
  // already COMPLETED their assessment, since they are also !hasInProgress and
  // also have a null date of birth. They would be told to go and ask their
  // school for something they do not need, and — the actual regression — the
  // branch below would become unreachable for them, taking with it the
  // completedReportId button that is their only route from here to the report
  // they already have.
  //
  // Stated as a condition rather than left to branch ORDER for the same reason.
  // Putting this block after the allocation lock would fix the symptom today and
  // break again the first time someone reorders two adjacent early returns. The
  // condition says what this screen is actually for: a student who has an
  // assessment to start, and cannot start it yet.
  if (showsSchoolDataIncomplete) {
    return (
      <PageLayout variant="gradient">
        <div className="flex items-center justify-center px-4 py-12 min-h-[calc(100vh-12rem)]">
          <div className="max-w-md w-full text-center space-y-6 rounded-xl p-8">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10">
              <CalendarDays className="w-8 h-8 text-primary" />
            </div>
            <div className="space-y-2">
              <h1 className="text-4xl md:text-5xl font-bold">{t("schoolDataIncomplete.title")}</h1>
              <p className="text-lg text-muted-foreground">{t("schoolDataIncomplete.body")}</p>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  if (showsPersonalPoolEmpty) {
    return (
      <PageLayout variant="gradient">
        <div className="flex items-center justify-center px-4 py-12 min-h-[calc(100vh-12rem)]">
          <div className="max-w-md w-full text-center space-y-6 rounded-xl p-8" data-testid="screen-personal-pool-empty">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10">
              <ClipboardCheck className="w-8 h-8 text-primary" />
            </div>
            <div className="space-y-2">
              <h1 className="text-4xl md:text-5xl font-bold">{t("personalPoolEmpty.title")}</h1>
              <p className="text-lg text-muted-foreground">{t("personalPoolEmpty.body")}</p>
            </div>
            <div className="space-y-3">
              <Button asChild size="lg" className="w-full text-lg px-8 py-6 rounded-full shadow-xl" data-testid="button-pool-empty-view-reports">
                <a href={completedReportId ? `/results?assessmentId=${completedReportId}` : "/profile"}>
                  {t("personalPoolEmpty.viewReports")}
                </a>
              </Button>
              <Button asChild variant="ghost" size="sm" className="w-full" data-testid="link-pool-empty-request">
                <a href={`mailto:support@futurepath.ae?subject=${encodeURIComponent(t("personalPoolEmpty.requestSubject"))}`}>
                  {t("personalPoolEmpty.request")}
                </a>
              </Button>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  if (showsNoLicence) {
    return (
      <PageLayout variant="gradient">
        <div className="flex items-center justify-center px-4 py-12 min-h-[calc(100vh-12rem)]">
          <div className="max-w-md w-full text-center space-y-6 rounded-xl p-8" data-testid="screen-no-licence">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10">
              <ClipboardCheck className="w-8 h-8 text-primary" />
            </div>
            <div className="space-y-2">
              <h1 className="text-3xl md:text-4xl font-bold">{t("noLicence.title")}</h1>
              <p className="text-lg text-muted-foreground">{t("noLicence.body")}</p>
            </div>
            {completedReportId && (
              <Button asChild size="lg" className="w-full text-lg px-8 py-6 rounded-full shadow-xl" data-testid="button-no-licence-view-report">
                <a href={`/results?assessmentId=${completedReportId}`}>{t("lock.viewReport")}</a>
              </Button>
            )}
          </div>
        </div>
      </PageLayout>
    );
  }

  if (showsRepeatBlocked) {
    return (
      <PageLayout variant="gradient">
        <div className="flex items-center justify-center px-4 py-12 min-h-[calc(100vh-12rem)]">
          <div className="max-w-md w-full text-center space-y-6 rounded-xl p-8" data-testid="screen-repeat-blocked">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10">
              <ClipboardCheck className="w-8 h-8 text-primary" />
            </div>
            <div className="space-y-2">
              <h1 className="text-3xl md:text-4xl font-bold">{t("repeat.blockedTitle")}</h1>
              <p className="text-lg text-muted-foreground">{t("repeat.blockedBody")}</p>
            </div>
            {completedReportId && (
              <Button asChild size="lg" className="w-full text-lg px-8 py-6 rounded-full shadow-xl" data-testid="button-repeat-view-report">
                <a href={`/results?assessmentId=${completedReportId}`}>{t("lock.viewReport")}</a>
              </Button>
            )}
          </div>
        </div>
      </PageLayout>
    );
  }

  if (showsRepeatWarning) {
    return (
      <PageLayout variant="gradient">
        <div className="flex items-center justify-center px-4 py-12 min-h-[calc(100vh-12rem)]">
          <div className="max-w-md w-full text-center space-y-6 rounded-xl p-8" data-testid="screen-repeat-warning">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10">
              <ClipboardCheck className="w-8 h-8 text-primary" />
            </div>
            <div className="space-y-2">
              <h1 className="text-3xl md:text-4xl font-bold">{t("repeat.title")}</h1>
              <p className="text-lg text-muted-foreground">
                {isOrgStudent ? t("repeat.bodySchool") : t("repeat.body")}
              </p>
            </div>
            {completedReportId && (
              <Button asChild size="lg" className="w-full text-lg px-8 py-6 rounded-full shadow-xl" data-testid="button-repeat-view-report">
                <a href={`/results?assessmentId=${completedReportId}`}>{t("lock.viewReport")}</a>
              </Button>
            )}
            <Button variant="outline" className="w-full rounded-full" onClick={() => setRepeatAcknowledged(true)} data-testid="button-repeat-continue">
              {t("repeat.continue")}
            </Button>
          </div>
        </div>
      </PageLayout>
    );
  }

  // LOCKED: org_student who has used their one allocation and has nothing in
  // progress. Individuals/guests (isOrgStudent === false) and mid-assessment or
  // fresh students never reach this branch.
  if (showsCompletionLock) {
    return (
      <PageLayout variant="gradient">
        <div className="flex items-center justify-center px-4 py-12 min-h-[calc(100vh-12rem)]">
          <div className="max-w-md w-full text-center space-y-6 rounded-xl p-8">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10">
              <ClipboardCheck className="w-8 h-8 text-primary" />
            </div>
            <div className="space-y-2">
              <h1 className="text-4xl md:text-5xl font-bold">{t("lock.title")}</h1>
              <p className="text-lg text-muted-foreground">{t("lock.orgStudentBody")}</p>
            </div>
            {completedReportId && (
              <Button asChild size="lg" className="w-full text-lg px-8 py-6 rounded-full shadow-xl">
                <a href={`/results?assessmentId=${completedReportId}`}>{t("lock.viewReport")}</a>
              </Button>
            )}
          </div>
        </div>
      </PageLayout>
    );
  }

  // FREE ACCOUNT AT THE CAP. Deliberately NOT a redirect to pricing — that is the
  // behaviour this change removes. The primary action is the reports they
  // already have; the upsell is secondary and phrased as more assessments, not
  // as the only way out of this screen.
  if (showsFreeCapReached) {
    return (
      <PageLayout variant="gradient">
        <div className="flex items-center justify-center px-4 py-12 min-h-[calc(100vh-12rem)]">
          <div className="max-w-md w-full text-center space-y-6 rounded-xl p-8">
            <div className="inline-flex items-center justify-center w-16 h-16 rounded-full bg-primary/10">
              <ClipboardCheck className="w-8 h-8 text-primary" />
            </div>
            <div className="space-y-2">
              <h1 className="text-4xl md:text-5xl font-bold">{t("freeCap.title")}</h1>
              <p className="text-lg text-muted-foreground">
                {t("freeCap.body", { cap: FREE_ASSESSMENT_CAP })}
              </p>
            </div>
            <div className="space-y-3">
              <Button asChild size="lg" className="w-full text-lg px-8 py-6 rounded-full shadow-xl" data-testid="button-free-cap-view-reports">
                <a href={completedReportId ? `/results?assessmentId=${completedReportId}` : "/profile"}>
                  {t("freeCap.viewReports")}
                </a>
              </Button>
              <Button asChild variant="ghost" size="sm" className="w-full" data-testid="link-free-cap-upgrade">
                <a href={withReturnTo("/tier-selection", currentPathWithQuery())}>{t("freeCap.upgrade")}</a>
              </Button>
            </div>
          </div>
        </div>
      </PageLayout>
    );
  }

  return (
    <main id="main-content" className="min-h-screen bg-gradient-to-br from-primary/5 via-background to-accent/5 pb-12">
      <AlertDialog open={sameGradePrompt} onOpenChange={setSameGradePrompt}>
        <AlertDialogContent data-testid="dialog-same-grade-repeat">
          <AlertDialogHeader>
            <AlertDialogTitle>{t("repeat.title")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("repeat.sameGradeBody", {
                grade: (toCanonicalGrade(assessmentData.grade) ?? "").replace(/^grade/, ""),
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              data-testid="button-same-grade-cancel"
              onClick={() => {
                if (currentStep !== 1) setCurrentStep(1);
              }}
            >
              {t("repeat.changeGrade")}
            </AlertDialogCancel>
            <AlertDialogAction
              data-testid="button-same-grade-continue"
              onClick={() => {
                confirmedRepeatGradeRef.current = toCanonicalGrade(assessmentData.grade);
                setSameGradePrompt(false);
                void handleNext();
              }}
            >
              {t("repeat.continueSameGrade")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {/* NO LICENCE, ASSESSMENT UNDER WAY (owner, 2026-12-08): the student
          may continue or start over, and is told the report will wait for the
          school to allocate a licence. */}
      {licenceMissing && !showsNoLicence && (
        <div className="bg-amber-500/10 border-b border-amber-500/40" role="status" data-testid="banner-no-licence">
          <div className="max-w-6xl mx-auto px-4 py-3 text-sm">{t("noLicence.banner")}</div>
        </div>
      )}

      {/* Guest Banner — "create an account to save your progress".
          GATED ON assessmentId, which is what makes that sentence true. It is
          set by the POST handleNext fires on leaving Subjects (step 3), so the
          banner first appears on the Quiz (step 4).
          Before then the offer is not merely premature, it is false in the
          damaging direction: handleSaveAndLogin is a full-page redirect to
          /api/login, which discards every piece of React state on the way out,
          and the sessionStorage draft that would otherwise carry it is not
          written yet — the effect that writes DRAFT_KEY returns early while
          assessmentId is null. On steps 1-3 the button destroyed exactly the
          progress it offered to save. From step 4 both survive the redirect:
          the row exists server-side against the guest token, and the draft is
          in sessionStorage.
          assessmentId rather than `currentStep >= 4` deliberately — the id
          being set IS the condition, and it stays correct if the save point
          moves. It also covers a guest resuming a draft, who has a row from
          the start. */}
      {isGuest && !isAuthenticated && assessmentId && (
        <div className="bg-accent border-b border-accent-border sticky top-0 z-50 backdrop-blur-sm bg-accent/80">
          <div className="max-w-6xl mx-auto px-4 py-3 flex items-center justify-between">
            <div className="flex items-center gap-2">
              <span className="text-sm font-body text-accent-foreground">
                {t("guestBanner.text")}
              </span>
            </div>
            <Button
              size="sm"
              variant="default"
              onClick={handleSaveAndLogin}
              data-testid="button-save-login"
            >
              <LogIn className="w-4 h-4 me-2" aria-hidden="true" />
              {t("guestBanner.signUp")}
            </Button>
          </div>
        </div>
      )}

      {/* Header */}
      <div className="bg-background border-b sticky top-0 z-40 shadow-sm">
        <div className="max-w-6xl mx-auto px-4 py-4 flex items-center justify-between">
          {/* Brand block links home, the convention every other page follows
              (Header.tsx, Profile.tsx, StudentProgress.tsx — all `Link href="/"`
              with data-testid="link-home"). It was the only inert one.

              AN <a>, NOT A wouter <Link>, because the plain click has to reach
              guardedNavigate: this is the one page where leaving costs the
              viewer unsaved answers, and a Link would take a student out of a
              part-finished assessment silently. Keeping a real href rather than
              a button preserves what a link is — the status-bar target, the
              context menu, cmd/ctrl/shift-click into a new tab — and screen
              readers still announce a link, which is what it is.

              MODIFIED CLICKS PASS THROUGH DELIBERATELY. They open the landing
              page somewhere else and leave this tab, and its answers, untouched,
              so there is nothing to confirm; intercepting them would break
              "open in new tab" to guard against a loss that cannot happen. The
              plain click is the only one that leaves. */}
          <a
            href={logoHref}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
              e.preventDefault();
              // A student's home IS this page (owner, 2026-11-25), so the
              // logo stays here and asks nothing; it only scrolls to the top.
              if (logoHref === "/assessment") { window.scrollTo({ top: 0, behavior: "smooth" }); return; }
              guardedNavigate(logoHref);
            }}
            className="flex items-center gap-3 hover-elevate rounded-lg px-3 py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary focus-visible:ring-offset-2"
            data-testid="link-home"
          >
            <GraduationCap className="w-8 h-8 text-primary" aria-hidden="true" />
            <div>
              <h1 className="text-xl font-bold">{tCommon("header.brandName")}</h1>
              <p className="text-sm text-muted-foreground font-body">{t("header.subtitle")}</p>
            </div>
          </a>
          <div className="flex gap-2">
            {user?.accountType === 'superadmin' && (
              <>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => guardedNavigate("/superadmin")}
                  data-testid="button-nav-superadmin"
                >
                  <Shield className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.superadmin")}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => guardedNavigate("/admin/organizations")}
                  data-testid="button-nav-admin"
                >
                  <Building2 className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.schools")}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => guardedNavigate("/admin")}
                  data-testid="button-nav-questions"
                >
                  <FileQuestion className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.quiz")}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => guardedNavigate("/analytics")}
                  data-testid="button-nav-analytics"
                >
                  <BarChart className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.analytics")}
                </Button>
              </>
            )}
            {user?.accountType === 'org_admin' && (
              <>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => guardedNavigate("/admin/organizations")}
                  data-testid="button-nav-admin"
                >
                  <Building2 className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.mySchool")}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => guardedNavigate("/analytics")}
                  data-testid="button-nav-analytics"
                >
                  <BarChart className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.analytics")}
                </Button>
              </>
            )}
            {/* NO "Assessment" NAV BUTTON HERE. This header is only ever rendered
                BY the assessment page, so the button pointed at the route the
                viewer is already on. It was worse than a no-op: it goes through
                guardedNavigate, so a student past step 1 got the "leave the
                assessment?" confirm — and then, on confirming, a setLocation to
                the page they were already looking at. It appeared twice, once in
                the org_admin group above and once in a catch-all branch that
                existed only to render it for everyone else, which is why the
                catch-all is gone entirely rather than emptied. The other nav
                buttons all point somewhere else and stay. */}
            {isAuthenticated && (
              <>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={() => guardedNavigate("/profile")}
                  data-testid="button-nav-profile"
                >
                  <User className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.profile")}
                </Button>
                <Button
                  variant="outline"
                  className="min-h-[44px]"
                  onClick={guardedLogout}
                  data-testid="button-logout"
                >
                  <LogOut className="w-4 h-4 me-2" aria-hidden="true" />
                  {tCommon("nav.logout")}
                </Button>
              </>
            )}
          </div>
        </div>
      </div>

      {/* Progress Tracker */}
      {/* Both tier arguments come from isPremiumFlow and must: totalSteps counts
          the steps, isPremiumFlow names them (stepIdsForTier), and labels drifting
          off the steps they label is the bug shared/assessmentFlow.ts exists to
          prevent. */}
      <ProgressTracker currentStep={currentStep} totalSteps={totalSteps} isPremiumFlow={isPremiumFlow} />

      {/* Resume Prompt — shown instead of step content when a saved draft is detected */}
      {resumePrompt && (
        <div className="max-w-2xl mx-auto px-4 py-16 flex items-center justify-center min-h-[60vh]">
          <div className="bg-card rounded-xl border shadow-md p-8 space-y-6 text-center w-full">
            <div className="w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center mx-auto">
              <PlayCircle className="w-8 h-8 text-primary" aria-hidden="true" />
            </div>
            <div className="space-y-2">
              <h2 className="text-2xl font-bold">{t("resume.title")}</h2>
              <p className="text-muted-foreground font-body">
                {t("resume.subtitle", { step: resumePrompt.currentStep, total: totalSteps })}
              </p>
              <p className="text-sm text-muted-foreground font-body">{t("resume.info")}</p>
            </div>
            <div className="flex flex-col sm:flex-row gap-3 justify-center">
              <Button
                size="lg"
                onClick={handleResume}
                className="flex-1 sm:flex-none"
                data-testid="button-resume-assessment"
              >
                <PlayCircle className="w-4 h-4 me-2" aria-hidden="true" />
                {t("resume.continueBtn", { step: resumePrompt.currentStep })}
              </Button>
              <Button
                size="lg"
                variant="outline"
                onClick={handleStartFresh}
                className="flex-1 sm:flex-none"
                data-testid="button-start-fresh"
              >
                <RotateCcw className="w-4 h-4 me-2" aria-hidden="true" />
                {t("resume.freshBtn")}
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Step Content */}
      <div
        className={resumePrompt ? "hidden" : "max-w-4xl mx-auto px-4"}
        role="region"
        aria-labelledby="assessment-step-heading"
      >
        <h2 id="assessment-step-heading" className="sr-only">
          {t("progress.stepOf", { current: currentStep, total: totalSteps })}
        </h2>
        {/* Step 1: Demographics (both tiers) */}
        {currentStep === 1 && (
          <DemographicsStep
            data={assessmentData}
            onUpdate={updateAssessmentData}
            onNext={handleNext}
            subjectSource={subjectSource}
            organizationName={(user as any)?.organizationName}
            predefinedGrade={(user as any)?.predefinedGrade}
            predefinedName={(user as any)?.predefinedName}
            predefinedAge={(user as any)?.predefinedAge}
            predefinedGender={(user as any)?.predefinedGender}
            /* An anonymous visitor with no account. Deliberately
               !isAuthenticated rather than the `isGuest` state above, which is
               set from a ?guest=true URL parameter and describes which FLOW
               was entered, not whether an account exists. The server decides
               the same question with `!userId`, and the two must agree or the
               form would ask for fields the server then discards. */
            isGuest={!isAuthenticated}
          />
        )}
        
        {/* Step 2: Country + curriculum — SHARED SPINE (L2). Declared BEFORE
            subjects: country and curriculum are the frame the subject list is
            chosen inside, and the quiz filters its question pool on
            {countryId, grade, curriculum}. (Country was step 3 until this swap,
            and premium-only before Phase 3.) */}
        {/* THE SKIPPED-PAST STUDENT STILL GETS TOLD. A school student, or a
            parent-registers account's child, whose details are all on file
            never sees DemographicsStep, so the notice that normally lives
            there would never reach them. Rendered only when the skip
            actually fired — a student who DID see step 1 has already been
            shown it, and repeating it on the next screen is noise, not
            transparency. */}
        {currentStep === 2 && subjectSource === 'org' && demographicsSkipped && (
          <div className="mb-6">
            <SchoolConsentNotice schoolName={(user as any)?.organizationName} />
          </div>
        )}
        {currentStep === 2 && subjectSource === 'parentRegistered' && demographicsSkipped && (
          <div className="mb-6">
            <ParentConsentNotice />
          </div>
        )}

        {currentStep === 2 && (
          <CountryStep
            data={assessmentData}
            onUpdate={updateAssessmentData}
            onNext={handleNext}
            onBack={() => setCurrentStep(1)}
            subjectSource={subjectSource}
          />
        )}
        
        {/* Step 3: Subjects (both tiers) — chosen once country/curriculum are
            known. This is also the save point: handleNext persists here so the
            quiz at step 4 has an assessmentId AND a stored curriculum. */}
        {currentStep === 3 && (
          <SubjectsStep
            data={assessmentData}
            onUpdate={updateAssessmentData}
            onNext={handleNext}
            onBack={() => setCurrentStep(2)}
          />
        )}
        
        {/* Step 4: Quiz — SHARED SPINE (L2). Was premium-only here; free used to
            take the quiz LAST, at step 7, where finishing it also fired report
            generation. It is now mid-flow for both tiers and simply advances.
            handleNext saved at step 3, so assessmentId is set by the time we
            get here — the fallback below is for a save that silently failed. */}
        {currentStep === 4 && (
          <>
            {assessmentId ? (
              <QuizStep
                assessmentId={assessmentId}
                quizDiscarded={quizDiscarded}
                onComplete={() => { setQuizDiscarded(false); setCurrentStep(5); }}
                onBack={() => { setQuizDiscarded(false); setCurrentStep(3); }}
              />
            ) : (
              <div className="flex flex-col items-center justify-center min-h-[400px] space-y-4">
                <p className="text-lg text-destructive font-semibold">{t("errors.loadingQuiz")}</p>
                <p className="text-muted-foreground">{t("errors.loadingQuizDesc")}</p>
              </div>
            )}
          </>
        )}
        
        {/* Step 5: RIASEC (premium) | Interests (free) — divergence begins */}
        {currentStep === 5 && (
          <>
            {isPremiumFlow ? (
              <RiasecStep
                onComplete={handleRiasecComplete}
                onBack={() => setCurrentStep(4)}
              />
            ) : (
              <InterestsStep
                data={assessmentData}
                onUpdate={updateAssessmentData}
                onNext={handleNext}
                onBack={() => setCurrentStep(4)}
              />
            )}
          </>
        )}
        
        {/* Step 6: CVQ (premium) | Aspirations (free — LAST INPUT STEP, generates) */}
        {currentStep === 6 && (
          <>
            {isPremiumFlow ? (
              assessmentId ? (
                <CVQStep
                  assessmentId={assessmentId}
                  responses={assessmentData.cvqResponses}
                  onUpdate={(responses) => updateAssessmentData("cvqResponses", responses)}
                  onNext={handleNext}
                  onBack={() => setCurrentStep(5)}
                />
              ) : (
                <div className="flex flex-col items-center justify-center min-h-[400px] space-y-4">
                  <p className="text-lg text-destructive font-semibold">{t("errors.notFound")}</p>
                  <p className="text-muted-foreground">{t("errors.notFoundDesc")}</p>
                  <Button onClick={() => setCurrentStep(5)} data-testid="button-back-to-assessment">
                    {t("errors.goBack")}
                  </Button>
                </div>
              )
            ) : (
              <AspirationsStep
                data={assessmentData}
                onUpdate={updateAssessmentData}
                onNext={handleNext}
                onBack={() => setCurrentStep(5)}
                isGenerating={isGenerating}
                submitError={aspirationsError}
              />
            )}
          </>
        )}
        
        {/* Step 7: Aspirations (premium — LAST INPUT STEP, generates).
            Free has no step 7: its step 7 is Results, which is a separate page. */}
        {currentStep === 7 && isPremiumFlow && (
          <AspirationsStep
            data={assessmentData}
            onUpdate={updateAssessmentData}
            onNext={handleNext}
            onBack={() => setCurrentStep(6)}
            isGenerating={isGenerating}
            submitError={aspirationsError}
          />
        )}
      </div>
      {/* The footer (owner, 2026-11-25). Its links open in a new tab here, so
          reading the Terms mid-assessment does not leave the form. */}
      <Footer openInNewTab />
    </main>
  );
}
