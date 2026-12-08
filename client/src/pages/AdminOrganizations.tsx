import { useState, useEffect, useRef } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { Link, useLocation } from "wouter";
import { Button } from "@/components/ui/button";
import { useLanguage } from "@/contexts/LanguageContext";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, AlertDialogTrigger } from "@/components/ui/alert-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Badge } from "@/components/ui/badge";
import { useToast } from "@/hooks/use-toast";
import { useAuth } from "@/hooks/useAuth";
import { homePathFor } from "@/lib/signInDestination";
import { StaffOnly } from "@/components/StaffOnly";
import { queryClient, apiRequest, serverErrorMessage, serverErrorCode } from "@/lib/queryClient";
import { validateEmail } from "@/lib/utils";
import { BULK_REQUIRED_COLUMNS, parseBulkStudentCsv } from "@/lib/bulkStudentCsv";
import { SCHOOL_GRADES, gradeToNumber } from "@shared/grade";
import { MAX_STUDENT_AGE_YEARS, MIN_STUDENT_AGE_YEARS, ageOnDate, toDateOnlyString } from "@shared/dateOfBirth";
import { Checkbox } from "@/components/ui/checkbox";
import { Switch } from "@/components/ui/switch";
import { Separator } from "@/components/ui/separator";
import { 
  Home, Plus, Download, Upload, Edit, Trash2, GraduationCap, 
  Users, Building2, Key, RefreshCw, FileDown, Lock, LockOpen, User, LogOut, BarChart, Shield, FileQuestion, Gift,
  Link as LinkIcon, X, ClipboardCheck, AlertTriangle, Eye, RotateCcw,
  Ticket,
} from "lucide-react";
import { StickyNote } from "@/components/StickyNote";
import ContributeQuestions from "@/components/admin/ContributeQuestions";
import SchoolBilling from "@/components/admin/SchoolBilling";
import { OrganizationConsentCard, ORG_CONSENT_ANCHOR_ID, useOrganizationConsent } from "@/components/admin/OrganizationConsentCard";
import { CONSENT_REQUIRED_CODE } from "@shared/consentRequired";
import { NO_COMPLETED_ASSESSMENTS_IN_SELECTION_CODE } from "@shared/bulkExportSelection";
import { AnnouncementBanner } from "@/components/AnnouncementBanner";
import { useTranslation } from "react-i18next";
import { LanguageToggle } from "@/components/layout/LanguageToggle";

/**
 * THE ONE SERVER FAILURE THIS PAGE TRANSLATES ITSELF.
 *
 * The enrolment gate answers 409 with code CONSENT_REQUIRED (server/utils/
 * consentGate.ts) on every path that creates a school student. Its `message` is
 * an English literal in server code, so rendering it — which is what every
 * onError on this page does by default — shows an Arabic-locale admin an
 * English sentence at the one moment they are being told they cannot proceed.
 *
 * Returns null for everything else, so callers keep their existing fallback
 * chain (serverErrorMessage, then their own localized default) untouched.
 */
function consentBlockedMessage(error: unknown, t: (key: string) => string): string | null {
  return serverErrorCode(error) === CONSENT_REQUIRED_CODE ? t('orgs.consentBlocked') : null;
}

// Returns whether the download actually succeeded. Callers that chain a
// follow-up message (e.g. the bulk-export summary hint) must check this
// before showing it — this function already swallows its own failures into a
// toast, so an unchecked `await downloadFile(...)` looks like a completed
// step to its caller on every path, success or failure alike. That gap is
// what let the bulk-export "check the summary" toast fire even when nothing
// downloaded, for as long as the button has existed.
async function downloadFile(
  url: string,
  defaultFilename: string,
  toast: any,
  t: (key: string, options?: any) => string,
  setIsDownloading?: (v: boolean) => void,
  options?: {
    method?: string;
    body?: unknown;
    // Tried before the generic serverErrorMessage fallback, same as
    // consentBlockedMessage is for the mutation onError handlers elsewhere in
    // this file — lets one caller recognise a specific server error `code`
    // and render its own sentence (e.g. naming its own selection count,
    // which the server's message alone can't carry) without downloadFile
    // itself knowing about that domain.
    resolveErrorMessage?: (error: unknown) => string | null;
  },
): Promise<boolean> {
  try {
    setIsDownloading?.(true);
    // apiRequest (not a raw fetch) so a POST carries its CSRF token the same
    // way every other state-changing request on this page does, and so a
    // failure throws in the "<status>: {json}" shape serverErrorMessage/
    // serverErrorCode below already know how to parse.
    const response = await apiRequest(options?.method ?? "GET", url, options?.body);

    const contentDisposition = response.headers.get('Content-Disposition');
    let filename = defaultFilename;
    if (contentDisposition) {
      const match = contentDisposition.match(/filename="?([^";\n]+)"?/i);
      if (match) {
        filename = match[1];
      }
    }

    const blob = await response.blob();
    const downloadUrl = window.URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = downloadUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.URL.revokeObjectURL(downloadUrl);

    toast({ title: t('orgs.downloadedTitle'), description: t('orgs.downloadStartedDesc') });
    return true;
  } catch (error: unknown) {
    // serverErrorMessage, for consistency with the rest of this file (0dd5408)
    // and for the ?? — error.message is always a non-empty string, so under the
    // old || the localized fallback could never render and an untranslated
    // browser string ("Failed to fetch") reached a school admin in its place.
    //
    // Goes through apiRequest now, so this DOES see throwIfResNotOk's
    // "<status>: {json}" shape — resolveErrorMessage/serverErrorMessage/
    // serverErrorCode all parse that shape to read the server's `message`
    // and `code` fields.
    toast({
      title: t('orgs.downloadFailed'),
      description: options?.resolveErrorMessage?.(error) ?? serverErrorMessage(error) ?? t('orgs.downloadFailedDesc'),
      variant: "destructive"
    });
    return false;
  } finally {
    setIsDownloading?.(false);
  }
}

interface Organization {
  id: string;
  name: string;
  adminUserId: string;
  totalLicenses: number;
  usedLicenses: number;
  isUnlimitedLicenses: boolean;
  logoUrl?: string | null;
  countryId?: string | null;
  curriculum?: string | null;
  stripeCustomerId?: string;
  stripeSubscriptionId?: string;
  createdAt: string;
  pendingRewardCredits?: number;
  rewardCredits?: number;
}

interface Country {
  id: string;
  name: string;
  curricula?: string[] | null;
}

interface OrganizationMember {
  id: string;
  userId: string;
  organizationId: string;
  grade?: string;
  studentId?: string;
  // The name as the school typed it. Distinct from user.firstName/lastName
  // below, which are a lossy split of the same string — an edit form must
  // prefill from this one or a round-trip through the split would rewrite the
  // name. Nothing renders it yet; the members table shows the users copy
  // (:877).
  studentName?: string;
  studentGender?: string;
  // Canonical 'YYYY-MM-DD', straight from the date column. Optional because the
  // student rows that predate the column have none and none is derivable — the
  // edit form starts empty on exactly those rows, which is how they get filled.
  dateOfBirth?: string;
  role: string;
  hasCompletedAssessment: boolean;
  hasStartedAssessment: boolean;
  hasInProgressAssessment: boolean;
  isLocked: boolean;
  repeatAllowed?: boolean;
  // A licence allocated and not yet used (migration 050), and whether the
  // student already has a charged report for the grade they are in.
  licenceAllocatedAt?: string | null;
  reportForCurrentGrade?: boolean;
  passwordLastReset?: string;
  passwordResetBy?: string;
  user: {
    id: string;
    username: string;
    firstName: string;
    lastName: string;
    lastLoginAt?: string;
  };
}

/**
 * The name to show for a member.
 *
 * organization_members.student_name is the name of record — what the school
 * actually typed. users.firstName/lastName are a lossy split of it, and until
 * 94cd048 nothing could edit them, so every screen here rendered the split copy
 * instead. That made a rename look like it had not saved.
 *
 * Student rows always have student_name: migration 014 backfilled it from the
 * users columns and its CHECK has kept it non-null since. Admin rows legitimately
 * have none — the CHECK exempts them and no admin-creating path collects one — so
 * they fall back to the users columns, which is all they ever had.
 */
function memberDisplayName(member: OrganizationMember): string {
  const canonical = member.studentName?.trim();
  if (canonical) return canonical;
  return `${member.user.firstName} ${member.user.lastName}`.trim();
}

function getMemberStatus(member: OrganizationMember, t: (key: string) => string): { key: string; label: string; variant: "default" | "secondary" | "outline" | "destructive"; description: string } {
  if (member.role === 'admin') {
    return { key: 'admin', label: t('orgs.adminLabel'), variant: 'secondary', description: t('orgs.statusAdminDesc') };
  }
  if (member.hasCompletedAssessment) {
    return { key: 'completed', label: t('orgs.completedLabel'), variant: 'default', description: t('orgs.statusCompletedDesc') };
  }
  if (member.hasInProgressAssessment) {
    return { key: 'in_progress', label: t('orgs.inProgressLabel'), variant: 'outline', description: t('orgs.statusInProgressDesc') };
  }
  if (member.user.lastLoginAt) {
    return { key: 'active', label: t('orgs.activeLabel'), variant: 'outline', description: t('orgs.statusActiveDesc') };
  }
  return { key: 'not_active', label: t('orgs.notActiveLabel'), variant: 'secondary', description: t('orgs.statusNotActiveDesc') };
}

export default function AdminOrganizations() {
  return <StaffOnly><AdminOrganizationsPage /></StaffOnly>;
}

function AdminOrganizationsPage() {
  const { user } = useAuth();
  const { toast } = useToast();
  const { t } = useTranslation('admin');
  const { language, setLanguage } = useLanguage();
  // A school admin's button says "My School"; the tab said "Schools".
  const titleKey = user?.accountType === 'org_admin' ? 'pageTitles.mySchool' : 'pageTitles.adminOrganizations';
  useEffect(() => { document.title = t(titleKey); }, [t, titleKey]);
  const [, navigate] = useLocation();
  const [selectedOrgId, setSelectedOrgId] = useState<string | null>(null);
  const [isCreateOrgDialogOpen, setIsCreateOrgDialogOpen] = useState(false);
  const [isEditOrgDialogOpen, setIsEditOrgDialogOpen] = useState(false);
  const [isCreateMemberDialogOpen, setIsCreateMemberDialogOpen] = useState(false);
  const [isBulkUploadDialogOpen, setIsBulkUploadDialogOpen] = useState(false);
  const [selectedMemberIds, setSelectedMemberIds] = useState<string[]>([]);
  const [schoolSearchQuery, setSchoolSearchQuery] = useState("");
  const [letterFilter, setLetterFilter] = useState<string | null>(null);
  const [roleFilter, setRoleFilter] = useState<"all" | "admin" | "student">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "not_active" | "active" | "in_progress" | "completed">("all");
  const [licenceFilter, setLicenceFilter] = useState<"all" | "allocated" | "none" | "used">("all");
  const [bulkResetResults, setBulkResetResults] = useState<Array<{ userId: string; username: string | null; newPassword: string | null; success: boolean; error?: string }>>([]);
  const [isBulkResetResultsModalOpen, setIsBulkResetResultsModalOpen] = useState(false);

  const { data: organizations = [], isLoading: orgsLoading } = useQuery<Organization[]>({
    queryKey: ['/api/admin/organizations'],
  });

  // Get unique first letters from organization names for the A-Z filter
  const availableLetters = Array.from(
    new Set(organizations.map(org => org.name.charAt(0).toUpperCase()))
  ).sort();

  const filteredOrganizations = organizations.filter((org) => {
    // Apply search filter
    if (schoolSearchQuery && !org.name.toLowerCase().includes(schoolSearchQuery.toLowerCase())) {
      return false;
    }
    // Apply letter filter
    if (letterFilter && !org.name.toUpperCase().startsWith(letterFilter)) {
      return false;
    }
    return true;
  });

  const { data: members = [], isLoading: membersLoading, isSuccess: membersLoaded } = useQuery<OrganizationMember[]>({
    queryKey: ['/api/admin/organizations', selectedOrgId, 'members'],
    enabled: !!selectedOrgId,
  });

  const selectedOrg = organizations.find(org => org.id === selectedOrgId);

  // EditOrganizationForm needs this: the PATCH endpoint locks country and
  // curriculum once a school has students. The organization row carries no
  // student count, but the edit dialog only ever opens for selectedOrg, and the
  // members query above is already loaded for exactly that school — so the form
  // can be told without a second request. Admin rows share the members table and
  // are not what the lock is about, hence the role filter.
  //
  // undefined, not 0, until the query has actually resolved: the form treats an
  // unknown count as LOCKED. `members` defaults to [] while in flight, and
  // reporting that as "no students" would leave the selects editable for an
  // admin to start a change the server then refuses — the 400 arriving after the
  // work, rather than the disable arriving before it. isSuccess rather than
  // !isLoading because a disabled query (no school selected) is pending, not
  // loading, and because a fresh queryKey has no data to fall back on when the
  // selected school changes.
  const selectedOrgStudentCount = membersLoaded
    ? members.filter(m => m.role === 'student').length
    : undefined;

  /**
   * THE PRE-EMPTIVE HALF OF THE ENROLMENT GATE — the same argument as
   * selectedOrgStudentCount above: the disable arriving before the work, rather
   * than the refusal arriving after it. Without this an admin fills in a
   * minor's name, grade, gender and date of birth, submits, and only then
   * learns the school has not attested.
   *
   * NOT THE ENFORCEMENT, and must never become it. The gate is server-side on
   * all three enrolment paths (server/utils/consentGate.ts) and stays there;
   * this only stops the wasted typing.
   *
   * UNKNOWN IS NOT BLOCKED, and here that reverses the rule above rather than
   * following it. /api/my-organization/consent is org_admin-only by design
   * (3a7e48a: a superadmin must not attest for a school), so a superadmin
   * viewing a school has no consent state to read and never will — treating
   * unknown as blocked would permanently disable a control for them on a fact
   * they cannot query. They keep the server's answer, which since e267331 is a
   * translated one. For an org_admin unknown means only that the query is in
   * flight, which resolves in a moment.
   */
  const isOrgAdmin = user?.accountType === 'org_admin';
  const { data: consentState } = useOrganizationConsent(!!isOrgAdmin);
  const enrolmentBlocked = !!isOrgAdmin && consentState !== undefined && consentState.consent === null;

  const scrollToConsentCard = () => {
    document.getElementById(ORG_CONSENT_ANCHOR_ID)?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  // Auto-select first organization for org_admin when organizations load
  useEffect(() => {
    if (user?.accountType === 'org_admin' && organizations.length > 0 && !selectedOrgId) {
      setSelectedOrgId(organizations[0].id);
    }
  }, [organizations, selectedOrgId, user?.accountType]);

  // Reset selected members and filters when changing organizations
  useEffect(() => {
    setSelectedMemberIds([]);
    setRoleFilter("all");
    setStatusFilter("all");
    setLicenceFilter("all");
  }, [selectedOrgId]);

  // ALLOCATE OR REVOKE LICENCES (owner, 2026-12-08). All or nothing on the
  // server: if fewer are free than selected, nothing is allocated and the
  // admin is told both figures.
  const licencesMutation = useMutation({
    mutationFn: async ({ memberIds, action }: { memberIds: string[]; action: 'allocate' | 'revoke' }) => {
      const res = await apiRequest('POST', `/api/admin/organizations/${selectedOrgId}/members/licences`, { memberIds, action });
      return { action, body: await res.json() };
    },
    onSuccess: ({ action, body }) => {
      const skippedReport = (body.skipped ?? []).filter((x: { reason: string }) => x.reason === 'has_report_for_grade').length;
      const description = action === 'allocate'
        ? [t('orgs.licencesAllocatedToast', { count: body.allocated }), skippedReport ? t('orgs.licencesSkippedReport', { count: skippedReport }) : ''].filter(Boolean).join(' ')
        : t('orgs.licencesRevokedToast', { count: body.revoked });
      // Nothing changed is not a success: say so in the title (seen live,
      // 2026-12-08: "Success" over "Licences allocated: 0").
      const changed = action === 'allocate' ? (body.allocated ?? 0) : (body.revoked ?? 0);
      const title = changed > 0
        ? t('superadmin.success')
        : t(action === 'allocate' ? 'orgs.nothingAllocatedTitle' : 'orgs.nothingRevokedTitle');
      toast({ title, description });
      setSelectedMemberIds([]);
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', selectedOrgId, 'members'] });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
    },
    onError: (error: any) => {
      const body = parseErrorBody(error);
      toast({
        title: t('superadmin.error'),
        description: body?.code === 'NOT_ENOUGH_LICENCES'
          ? t('orgs.notEnoughLicences', { free: body.free, requested: body.requested })
          : serverErrorMessage(error) || t('orgs.licencesError'),
        variant: "destructive",
      });
    },
  });

  // Bulk delete mutation
  const bulkDeleteMutation = useMutation({
    mutationFn: async ({ memberIds, disposition }: { memberIds: string[]; disposition: 'erase' | 'detach' }) => {
      return apiRequest('POST', `/api/admin/organizations/${selectedOrgId}/members/bulk-delete`, { memberIds, disposition });
    },
    onSuccess: () => {
      toast({ title: t('superadmin.success'), description: t('orgs.bulkDeleteSuccess') });
      setSelectedMemberIds([]);
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', selectedOrgId, 'members'] });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
    },
    onError: (error: any) => {
      toast({ 
        title: t('superadmin.error'), 
        description: serverErrorMessage(error) || t('orgs.bulkDeleteError'), 
        variant: "destructive" 
      });
    },
  });

  // Bulk reset passwords mutation
  const bulkResetPasswordsMutation = useMutation({
    mutationFn: async (memberIds: string[]) => {
      const res = await apiRequest('POST', `/api/admin/organizations/${selectedOrgId}/members/bulk-reset-passwords`, { memberIds });
      return res.json();
    },
    onSuccess: (data: any) => {
      const successCount = data.results.filter((r: any) => r.success).length;
      const failCount = data.results.filter((r: any) => !r.success).length;
      toast({ 
        title: t('orgs.bulkPasswordResetComplete'), 
        description: t('orgs.bulkPasswordResetResult', { success: successCount, fail: failCount }),
        variant: failCount > 0 ? "destructive" : "default"
      });
      setBulkResetResults(data.results);
      setIsBulkResetResultsModalOpen(true);
      setSelectedMemberIds([]);
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', selectedOrgId, 'members'] });
    },
    onError: (error: any) => {
      toast({ 
        title: t('superadmin.error'), 
        description: serverErrorMessage(error) || t('orgs.bulkPasswordResetError'), 
        variant: "destructive" 
      });
    },
  });

  // Filter members based on role and status
  // Licences allocated to students and not yet used (migration 050): held,
  // so not free to allocate. Counted from the roster already on the page.
  const allocatedCount = members.filter(m => m.role === 'student' && !!m.licenceAllocatedAt).length;

  const filteredMembers = members.filter(member => {
    // Role filter
    if (roleFilter === "admin" && member.role !== "admin") return false;
    if (roleFilter === "student" && member.role === "admin") return false;
    
    // Status filters describe a STUDENT's progress. An administrator has none,
    // so any status filter leaves them out; it used to let them through, and
    // "Completed" listed the admin among the students who had finished.
    if (statusFilter !== "all" && member.role === "admin") return false;
    if (licenceFilter !== "all") {
      if (member.role === "admin") return false;
      if (licenceState(member) !== licenceFilter) return false;
    }
    if (statusFilter !== "all") {
      const status = getMemberStatus(member, t);
      if (statusFilter === "not_active" && status.key !== "not_active") return false;
      if (statusFilter === "active" && status.key !== "active") return false;
      if (statusFilter === "in_progress" && status.key !== "in_progress") return false;
      if (statusFilter === "completed" && status.key !== "completed") return false;
    }
    
    return true;
  });

  // Check/uncheck all members (excluding admins and locked members)
  const selectableMembers = filteredMembers.filter(m => !m.isLocked && m.role !== 'admin');
  const toggleAllMembers = () => {
    if (selectedMemberIds.length === selectableMembers.length) {
      setSelectedMemberIds([]);
    } else {
      setSelectedMemberIds(selectableMembers.map(m => m.id));
    }
  };

  // Toggle individual member
  const toggleMember = (memberId: string) => {
    setSelectedMemberIds(prev => 
      prev.includes(memberId) 
        ? prev.filter(id => id !== memberId)
        : [...prev, memberId]
    );
  };

  const handleLogout = () => {
    window.location.href = "/api/logout";
  };

  return (
    <div className="min-h-screen bg-gradient-to-br from-primary/10 via-background to-accent/10">
      <header className="sticky top-0 z-50 bg-background/80 backdrop-blur-sm border-b">
        <div className="max-w-7xl mx-auto px-4 py-4 flex items-center justify-between">
          <Link href={homePathFor(user?.accountType)} className="flex items-center gap-2 hover-elevate rounded-lg px-3 py-2">
            <GraduationCap className="w-6 h-6 text-primary" />
            <span className="font-bold text-lg">{t('nav.brand')}</span>
            {user?.accountType === 'superadmin' && <Badge variant="secondary">{t('badges.superadmin')}</Badge>}
            {user?.accountType === 'org_admin' && <Badge variant="secondary">{t('badges.schoolAdmin')}</Badge>}
          </Link>
          <div className="flex gap-2">
            {user?.accountType === 'superadmin' && (
              <>
                <Button variant="outline" size="sm" asChild data-testid="button-nav-superadmin">
                  <Link href="/superadmin">
                    <Shield className="w-4 h-4 me-2" />
                    {t('nav.superAdmin')}
                  </Link>
                </Button>
                <Button variant="outline" size="sm" asChild data-testid="button-nav-admin">
                  <Link href="/admin/organizations">
                    <Building2 className="w-4 h-4 me-2" />
                    {t('nav.schools')}
                  </Link>
                </Button>
                <Button variant="outline" size="sm" asChild data-testid="button-nav-questions">
                  <Link href="/admin">
                    <FileQuestion className="w-4 h-4 me-2" />
                    {t('nav.quiz')}
                  </Link>
                </Button>
                <Button variant="outline" size="sm" asChild data-testid="button-nav-analytics">
                  <Link href="/analytics">
                    <BarChart className="w-4 h-4 me-2" />
                    {t('nav.analytics')}
                  </Link>
                </Button>
              </>
            )}
            {user?.accountType === 'org_admin' && (
              <>
                <Button variant="outline" size="sm" asChild data-testid="button-nav-admin">
                  <Link href="/admin/organizations">
                    <Building2 className="w-4 h-4 me-2" />
                    {t('nav.mySchool')}
                  </Link>
                </Button>
                <Button variant="outline" size="sm" asChild data-testid="button-nav-analytics">
                  <Link href="/analytics">
                    <BarChart className="w-4 h-4 me-2" />
                    {t('nav.analytics')}
                  </Link>
                </Button>
              </>
            )}
            {user && (
              <>
                <Button variant="outline" size="sm" asChild data-testid="button-nav-profile">
                  <Link href="/profile">
                    <User className="w-4 h-4 me-2" />
                    {t('nav.profile')}
                  </Link>
                </Button>
                <Button 
                  variant="outline" 
                  size="sm" 
                  onClick={handleLogout}
                  data-testid="button-logout-admin-orgs"
                >
                  <LogOut className="w-4 h-4 me-2" />
                  {t('nav.logout')}
                </Button>
                <LanguageToggle testId="button-language-toggle-admin-orgs" />
              </>
            )}
          </div>
        </div>
      </header>

      <div className="max-w-4xl mx-auto px-4 pt-4">
        <AnnouncementBanner />
      </div>

      <div className="max-w-7xl mx-auto py-12 px-4 space-y-8">
        <div className="text-center">
          <div className="flex items-center justify-center gap-3 mb-4">
            <Building2 className="w-12 h-12 text-primary" />
            <h1 className="text-4xl md:text-5xl font-bold" data-testid="text-school-page-title">
              {isOrgAdmin ? t('orgs.titleMine') : t('orgs.title')}
            </h1>
          </div>
          <p className="text-muted-foreground text-lg">{isOrgAdmin ? t('orgs.orgAdminDesc') : t('orgs.superadminDesc')}</p>
        </div>

        {/* The school picker. A SUPERADMIN's only: a school admin has exactly
            one school, selected for them above, so "Select a school to manage
            / 1 school / Filter by letter" was a chooser with nothing to choose
            (the owner landed on it straight from a purchase, 2026-11-14). */}
        {!isOrgAdmin && (
        <Card>
          <CardHeader className="flex flex-row items-center justify-between gap-4 space-y-0 pb-4">
            <div>
              <CardTitle className="text-lg">{t('orgs.selectSchool')}</CardTitle>
              <CardDescription>{t('orgs.schoolCount', { count: organizations.length })}</CardDescription>
            </div>
            {user?.accountType !== 'org_admin' && (
              <Dialog open={isCreateOrgDialogOpen} onOpenChange={setIsCreateOrgDialogOpen}>
                <DialogTrigger asChild>
                  <Button size="sm" data-testid="button-create-school">
                    <Plus className="w-4 h-4 me-2" />
                    {t('orgs.addSchool')}
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <CreateOrganizationForm 
                    onSuccess={() => {
                      setIsCreateOrgDialogOpen(false);
                      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
                    }}
                  />
                </DialogContent>
              </Dialog>
            )}
          </CardHeader>
          <CardContent>
            {orgsLoading ? (
              <p className="text-sm text-muted-foreground text-center py-4">{t('orgs.loading')}</p>
            ) : organizations.length === 0 ? (
              <div className="text-center py-8">
                <StickyNote color="yellow" rotation="1" className="mx-auto mb-4">
                  <Building2 className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
                  <p className="text-sm text-muted-foreground">{t('orgs.noSchoolsYet')}</p>
                </StickyNote>
              </div>
            ) : (
              <div className="space-y-4">
                {organizations.length > 0 && (
                  <div className="space-y-3">
                    {/* Search input */}
                    <div className="relative">
                      <Input
                        placeholder={t('orgs.searchSchools')}
                        value={schoolSearchQuery}
                        onChange={(e) => {
                          setSchoolSearchQuery(e.target.value);
                          if (e.target.value) setLetterFilter(null); // Clear letter filter when searching
                        }}
                        className="max-w-sm"
                        data-testid="input-search-schools"
                      />
                    </div>
                    
                    {/* A-Z Letter Filter */}
                    <div className="flex flex-wrap gap-1 items-center">
                      <span className="text-xs text-muted-foreground mr-2">{t('orgs.filterByLetter')}</span>
                      <Button
                        variant={letterFilter === null ? "default" : "ghost"}
                        size="sm"
                        className="h-7 px-2 text-xs"
                        onClick={() => setLetterFilter(null)}
                        data-testid="letter-filter-all"
                      >
                        {t('orgs.allLetter')}
                      </Button>
                      {availableLetters.map((letter) => (
                        <Button
                          key={letter}
                          variant={letterFilter === letter ? "default" : "ghost"}
                          size="sm"
                          className="h-7 w-7 p-0 text-xs"
                          onClick={() => {
                            setLetterFilter(letter);
                            setSchoolSearchQuery(""); // Clear search when selecting a letter
                          }}
                          data-testid={`letter-filter-${letter}`}
                        >
                          {letter}
                        </Button>
                      ))}
                    </div>
                    
                    {/* Filter status */}
                    {(schoolSearchQuery || letterFilter) && (
                      <p className="text-xs text-muted-foreground">
                        {t('orgs.showingSchools', { count: filteredOrganizations.length, total: organizations.length })}
                        {letterFilter && t('orgs.startingWith', { letter: letterFilter })}
                        {schoolSearchQuery && t('orgs.matchingQuery', { query: schoolSearchQuery })}
                      </p>
                    )}
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  {filteredOrganizations.map((org) => (
                    <Button
                      key={org.id}
                      variant={selectedOrgId === org.id ? "default" : "outline"}
                      onClick={() => setSelectedOrgId(org.id)}
                      className="flex items-center gap-2"
                      data-testid={`org-item-${org.id}`}
                    >
                      <Building2 className="w-4 h-4" />
                      <span>{org.name}</span>
                      <Badge variant={selectedOrgId === org.id ? "secondary" : (org.isUnlimitedLicenses || org.usedLicenses < org.totalLicenses ? "default" : "secondary")} className="ml-1">
                        {org.isUnlimitedLicenses ? t('orgs.unlimited') : `${org.usedLicenses}/${org.totalLicenses}`}
                      </Badge>
                      {(org.pendingRewardCredits ?? 0) > 0 && (
                        <Badge variant="outline" className="ml-1 bg-orange-50 text-orange-700 border-orange-200">
                          <Gift className="w-3 h-3 mr-1" />
                          {t('orgs.pendingN', { n: org.pendingRewardCredits })}
                        </Badge>
                      )}
                    </Button>
                  ))}
                  {filteredOrganizations.length === 0 && (schoolSearchQuery || letterFilter) && (
                    <div className="text-center py-4 w-full">
                      <p className="text-sm text-muted-foreground">
                        {t('orgs.noSchoolsFound')}{letterFilter && t('orgs.startingWith', { letter: letterFilter })}{schoolSearchQuery && t('orgs.matchingQuery', { query: schoolSearchQuery })}
                      </p>
                      <Button 
                        variant="ghost" 
                        size="sm"
                        className="mt-2 text-primary"
                        onClick={() => { setLetterFilter(null); setSchoolSearchQuery(""); }}
                      >
                        {t('orgs.clearFilters')}
                      </Button>
                    </div>
                  )}
                </div>
              </div>
            )}
          </CardContent>
        </Card>
        )}

        {!selectedOrg ? (
          <Card className="flex items-center justify-center py-16">
            <CardContent className="text-center">
              <StickyNote color="blue" rotation="-1" className="mx-auto">
                <Users className="w-12 h-12 mx-auto mb-3 text-muted-foreground" />
                <p className="text-muted-foreground">
                  {isOrgAdmin ? t('orgs.loadingSchool') : t('orgs.selectSchoolHint')}
                </p>
              </StickyNote>
            </CardContent>
          </Card>
        ) : (
          <>
            {/* THE SCHOOL'S CONSENT ACT. org_admin only — a superadmin cannot
                attest on a school's behalf, by design (see
                server/routes/organization.routes.ts). Placed ABOVE the roster
                because it is a precondition of enrolling anyone, not a setting. */}
            {user?.accountType === 'org_admin' && selectedOrg && (
              <OrganizationConsentCard schoolName={selectedOrg.name} />
            )}

            {/* A SCHOOL WITH NO COUNTRY OR CURRICULUM IS TOLD SO (2026-11-15).
                Without both, enrolment, writing questions and reviewing other
                schools are all refused (409 SCHOOL_SETUP_REQUIRED), and before
                this the page said nothing: two cards were silently absent and
                New Submission opened with an empty subject list. AD School sat
                in that state on production. The fix is in Edit Details. */}
            {user?.accountType === 'org_admin' && selectedOrg && (!selectedOrg.countryId || !selectedOrg.curriculum) && (
              <Card className="border-amber-400" data-testid="card-school-setup-missing">
                <CardContent className="pt-6 flex flex-col sm:flex-row sm:items-center gap-4 justify-between">
                  <div className="flex gap-3">
                    <AlertTriangle className="w-5 h-5 mt-0.5 text-amber-600 shrink-0" />
                    <div className="space-y-1">
                      <p className="font-semibold">
                        {!selectedOrg.countryId ? t('orgs.setupMissingCountryTitle') : t('orgs.setupMissingCurriculumTitle')}
                      </p>
                      <p className="text-sm text-muted-foreground">{t('orgs.setupMissingBody')}</p>
                    </div>
                  </div>
                  <Button onClick={() => setIsEditOrgDialogOpen(true)} data-testid="button-setup-missing-edit">
                    {t('orgs.setupMissingAction')}
                  </Button>
                </CardContent>
              </Card>
            )}

            {/* Organization Details - Centered */}
            <Card>
              <CardHeader>
                <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    {selectedOrg.logoUrl && (
                      <img 
                        src={selectedOrg.logoUrl} 
                        alt={`${selectedOrg.name} logo`} 
                        className="h-12 w-12 object-contain rounded"
                        data-testid="img-org-logo-display"
                      />
                    )}
                    <div>
                      <CardTitle className="text-2xl">{selectedOrg.name}</CardTitle>
                      <CardDescription>{t('orgs.schoolIdLabel')} <span dir="ltr">{selectedOrg.id}</span></CardDescription>
                    </div>
                  </div>
                  <Dialog open={isEditOrgDialogOpen} onOpenChange={setIsEditOrgDialogOpen}>
                    <DialogTrigger asChild>
                      <Button variant="outline" size="sm" data-testid="button-edit-school">
                        <Edit className="w-4 h-4 mr-2" />
                        {t('orgs.editDetails')}
                      </Button>
                    </DialogTrigger>
                    <DialogContent>
                      <EditOrganizationForm 
                        organization={selectedOrg}
                        studentCount={selectedOrgStudentCount}
                        onSuccess={() => {
                          setIsEditOrgDialogOpen(false);
                          queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
                          // These answer 409 until a curriculum is set, and a
                          // cached 409 kept their cards hidden after the save.
                          queryClient.invalidateQueries({ queryKey: ['/api/contributions/gaps'] });
                          queryClient.invalidateQueries({ queryKey: ['/api/contributions/review-queue'] });
                        }}
                      />
                    </DialogContent>
                  </Dialog>
                </div>
              </CardHeader>
            </Card>

            {/* Licenses Section */}
            <div className={`grid grid-cols-1 gap-4 ${selectedOrg.isUnlimitedLicenses ? 'md:grid-cols-3' : 'md:grid-cols-4'}`}>
              <StickyNote color="green" rotation="1" className="p-6">
                <p className="text-sm text-muted-foreground mb-2">{t('orgs.licenseStatus')}</p>
                <p className="text-3xl font-bold">
                  {selectedOrg.isUnlimitedLicenses ? t('orgs.unlimited') : selectedOrg.totalLicenses}
                </p>
              </StickyNote>
              <StickyNote color="blue" rotation="-1" className="p-6">
                <p className="text-sm text-muted-foreground mb-2">{t('superadmin.licenseUtilization')}</p>
                <p className="text-3xl font-bold">{selectedOrg.usedLicenses}</p>
              </StickyNote>
              {!selectedOrg.isUnlimitedLicenses && (
                <StickyNote color="purple" rotation="-1" className="p-6" data-testid="tile-licences-allocated">
                  <p className="text-sm text-muted-foreground mb-2">{t('orgs.licencesAllocatedTile')}</p>
                  <p className="text-3xl font-bold">{allocatedCount}</p>
                </StickyNote>
              )}
              <StickyNote color="yellow" rotation="2" className="p-6">
                <p className="text-sm text-muted-foreground mb-2">{selectedOrg.isUnlimitedLicenses ? t('orgs.available') : t('orgs.licencesFreeTile')}</p>
                <p className="text-3xl font-bold">
                  {selectedOrg.isUnlimitedLicenses ? t('orgs.unlimited') : Math.max(0, selectedOrg.totalLicenses - selectedOrg.usedLicenses - allocatedCount)}
                </p>
              </StickyNote>
            </div>

            {/* BILLING, directly under the licence figures, because an invoice
                is the explanation of where those figures came from.

                org_admin ONLY, and not merely for tidiness: the route behind it
                derives the school from the SESSION, never from a request
                parameter, so a superadmin viewing school A would be shown their
                own organization's invoices instead. The superadmin view of any
                school's billing is the Invoices tab, which also shows drafts. */}
            {user?.accountType === 'org_admin' && <SchoolBilling />}

            {/* Students Roster - Full Width */}
            <Card>
              <CardHeader className="space-y-4 pb-4">
                <div className="flex flex-row items-center justify-between gap-4 flex-wrap">
                  <div>
                    <CardTitle className="text-lg">{t('orgs.roster')}</CardTitle>
                    <CardDescription>
                      {/* Students and administrators named apart: "9 members"
                          over a roster of 8 students read as a miscount
                          (seen live 2026-11-18). The filtered line still
                          counts rows, since a filter can show either. */}
                      {filteredMembers.length === members.length
                        ? [
                            t('orgs.rosterStudentCount', { count: members.filter(m => m.role !== 'admin').length }),
                            ...(members.some(m => m.role === 'admin')
                              ? [t('orgs.rosterAdminCount', { count: members.filter(m => m.role === 'admin').length })]
                              : []),
                          ].join(' · ')
                        : t('orgs.memberCountFiltered', { shown: filteredMembers.length, total: members.length })}
                      {selectedMemberIds.length > 0 && (
                        <span className="text-primary font-medium ml-2">
                          ({selectedMemberIds.length} selected)
                        </span>
                      )}
                    </CardDescription>
                  </div>
                  <div className="flex gap-2 flex-wrap items-center">
                    <Select value={roleFilter} onValueChange={(v) => setRoleFilter(v as typeof roleFilter)}>
                      <SelectTrigger className="w-[130px]" data-testid="select-role-filter">
                        <SelectValue placeholder={t('orgs.filterRole')} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">{t('orgs.allRoles')}</SelectItem>
                        <SelectItem value="admin">{t('orgs.admins')}</SelectItem>
                        <SelectItem value="student">{t('orgs.students')}</SelectItem>
                      </SelectContent>
                    </Select>
                    <Select value={statusFilter} onValueChange={(v) => setStatusFilter(v as typeof statusFilter)}>
                      <SelectTrigger className="w-[140px]" data-testid="select-status-filter">
                        <SelectValue placeholder={t('orgs.filterStatus')} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="all">{t('orgs.allStatus')}</SelectItem>
                        <SelectItem value="not_active">{t('orgs.notActive')}</SelectItem>
                        <SelectItem value="active">{t('orgs.active')}</SelectItem>
                        <SelectItem value="in_progress">{t('orgs.inProgress')}</SelectItem>
                        <SelectItem value="completed">{t('orgs.completed')}</SelectItem>
                      </SelectContent>
                    </Select>
                    {!selectedOrg.isUnlimitedLicenses && (
                      <Select value={licenceFilter} onValueChange={(v) => setLicenceFilter(v as typeof licenceFilter)}>
                        <SelectTrigger className="w-[160px]" data-testid="select-licence-filter">
                          <SelectValue placeholder={t('orgs.licenceCol')} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="all">{t('orgs.allLicences')}</SelectItem>
                          <SelectItem value="none">{t('orgs.licenceNone')}</SelectItem>
                          <SelectItem value="allocated">{t('orgs.licenceAllocated')}</SelectItem>
                          <SelectItem value="used">{t('orgs.licenceUsed')}</SelectItem>
                        </SelectContent>
                      </Select>
                    )}
                  </div>
                </div>
                <div className="flex gap-2 flex-wrap">
                  <Button
                    variant="outline"
                    size="sm"
                    data-testid="button-export-reports"
                    onClick={async () => {
                      const hasSelection = selectedMemberIds.length > 0;
                      const downloaded = await downloadFile(
                        `/api/admin/organizations/${selectedOrgId}/export/reports`,
                        'reports.zip',
                        toast,
                        t,
                        undefined,
                        hasSelection
                          ? {
                              method: "POST",
                              body: { memberIds: selectedMemberIds },
                              // Names the admin's OWN selection count, sourced
                              // from client state at click time — the server's
                              // `code` alone can't carry that number, and
                              // re-parsing it back out of English prose would
                              // just be a second, fragile way to know it.
                              resolveErrorMessage: (error) =>
                                serverErrorCode(error) === NO_COMPLETED_ASSESSMENTS_IN_SELECTION_CODE
                                  ? t('orgs.exportNoneSelectedCompleted', { count: selectedMemberIds.length })
                                  : null,
                            }
                          : undefined,
                      );
                      // Only worth telling the admin to check the in-zip summary
                      // if a zip actually arrived — downloadFile already showed
                      // its own failure toast otherwise.
                      if (downloaded) {
                        toast({
                          title: t('orgs.exportReportsSummaryHintTitle'),
                          description: t('orgs.exportReportsSummaryHintDesc'),
                        });
                      }
                    }}
                    // MIRRORS THE SERVER'S OWN PREDICATE, which is what this
                    // button was always meant to say. The endpoint builds the zip
                    // from members.filter(m => m.hasCompletedAssessment) and 404s
                    // with "No completed assessments found" when that is empty
                    // (admin.routes.ts:1503-1507), so this is the same question
                    // asked one layer up.
                    //
                    // Deliberately NOT narrowed to the current selection: doing
                    // so would disable the button exactly when the selection-
                    // aware 404 (see resolveErrorMessage above) is most useful —
                    // an admin who selected the wrong students should see that
                    // named as their own mistake, not find the button grayed out
                    // with no explanation.
                    //
                    // It previously read `m.isLocked`, and is_locked is never set
                    // to true anywhere: storage.lockOrganizationMember has zero
                    // callers, so the column sits at its false default forever.
                    // The count was therefore always 0 and the button was
                    // PERMANENTLY DISABLED — no school admin could export their
                    // students' reports from this screen, for any school, since it
                    // shipped. Do not re-gate this on is_locked without first
                    // giving that flag a writer.
                    disabled={members.filter(m => m.hasCompletedAssessment).length === 0}
                  >
                    <FileDown className="w-4 h-4 me-2" />
                    {selectedMemberIds.length > 0
                      ? t('orgs.exportSelectedReports', { count: selectedMemberIds.length })
                      : t('orgs.exportAllReports')}
                  </Button>
                  <Button 
                    variant="outline" 
                    size="sm" 
                    data-testid="button-export-csv"
                    onClick={() => {
                      downloadFile(
                        `/api/admin/organizations/${selectedOrgId}/export/csv`,
                        'student_data.csv',
                        toast,
                        t
                      );
                    }}
                    disabled={members.length === 0}
                  >
                    <Download className="w-4 h-4 me-2" />
                    {t('orgs.exportStudents')}
                  </Button>
                  {selectedMemberIds.length > 0 && (
                    <div className="flex gap-2 flex-wrap">
                      {!selectedOrg.isUnlimitedLicenses && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={licencesMutation.isPending}
                            onClick={() => licencesMutation.mutate({ memberIds: selectedMemberIds, action: 'allocate' })}
                            data-testid="button-bulk-allocate"
                          >
                            <Ticket className="w-4 h-4 me-2" />
                            {t('orgs.allocateLicences')}
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={licencesMutation.isPending}
                            onClick={() => licencesMutation.mutate({ memberIds: selectedMemberIds, action: 'revoke' })}
                            data-testid="button-bulk-revoke"
                          >
                            {t('orgs.revokeLicences')}
                          </Button>
                        </>
                      )}
                      {/* Asks first, as the superadmin's bulk reset does: one
                          click used to replace every selected student's
                          password at once (school-admin walk, 2026-11-15). */}
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button 
                            size="sm" 
                            variant="outline"
                            disabled={bulkResetPasswordsMutation.isPending}
                            data-testid="button-bulk-reset-passwords"
                          >
                            <Key className="w-4 h-4 me-2" />
                            {t('orgs.bulkReset')} ({selectedMemberIds.length})
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>{t('orgs.bulkReset')}</AlertDialogTitle>
                            <AlertDialogDescription>
                              {t('superadmin.confirmBulkResetBody', { count: selectedMemberIds.length })}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          <AlertDialogFooter>
                            <AlertDialogCancel data-testid="button-bulk-reset-cancel">{t('superadmin.cancel')}</AlertDialogCancel>
                            <AlertDialogAction
                              onClick={() => bulkResetPasswordsMutation.mutate(selectedMemberIds)}
                              data-testid="button-bulk-reset-confirm"
                            >
                              {t('orgs.bulkReset')}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                      <AlertDialog>
                        <AlertDialogTrigger asChild>
                          <Button variant="destructive" size="sm" data-testid="button-bulk-delete">
                            <Trash2 className="w-4 h-4 me-2" />
                            {t('orgs.bulkDelete')} ({selectedMemberIds.length})
                          </Button>
                        </AlertDialogTrigger>
                        <AlertDialogContent>
                          <AlertDialogHeader>
                            <AlertDialogTitle>{t('orgs.bulkDelete')}</AlertDialogTitle>
                            <AlertDialogDescription>
                              {t('orgs.removalDispositionIntro')}
                            </AlertDialogDescription>
                          </AlertDialogHeader>
                          {/* THE BUCKET COUNTS, SHOWN BEFORE THE CHOICE. The admin
                              doing this is not making a data-protection decision
                              and should not be asked to; what they need is to see
                              how many reports each option touches. withReports is
                              what "detach" preserves and "erase" destroys. */}
                          {(() => {
                            const selected = members.filter(m => selectedMemberIds.includes(m.id));
                            const withReports = selected.filter(m => m.hasCompletedAssessment).length;
                            const withoutReports = selected.length - withReports;
                            return (
                              <div className="rounded-lg border bg-muted/40 p-3 text-sm space-y-1">
                                {/* A group nobody selected is not drawn: "0 selected
                                    students have a completed report" read as a warning
                                    about nothing (seen live 2026-11-19). */}
                                {withReports > 0 && (
                                  <p data-testid="text-bucket-with-reports">
                                    {t('orgs.removalBucketWithReports', { count: withReports })}
                                  </p>
                                )}
                                {withoutReports > 0 && (
                                  <p data-testid="text-bucket-without-reports">
                                    {t('orgs.removalBucketWithoutReports', { count: withoutReports })}
                                  </p>
                                )}
                              </div>
                            );
                          })()}
                          {/* flex-col, overriding the component's base flex-col-reverse: below
                              640px the footer stacks, and col-reverse put the DESTRUCTIVE button
                              at the top of the stack — the first control a reader meets, in both
                              languages. flex-col makes the stack follow DOM order, so erase is
                              last on a phone as it already is on desktop. sm:flex-row in the base
                              is untouched, so desktop is unchanged. */}
                          <AlertDialogFooter className="flex-col sm:flex-wrap">
                            <AlertDialogCancel>{t('orgs.cancel')}</AlertDialogCancel>
                            {/* "Keep account & report" is only the recommended action
                                when someone selected HAS a report; with none it keeps
                                nothing worth keeping, so it is muted like the
                                per-student dialog's (seen live 2026-11-15: it was the
                                primary button over "0 with a report"). */}
                            <AlertDialogAction
                              onClick={() => bulkDeleteMutation.mutate({ memberIds: selectedMemberIds, disposition: 'detach' })}
                              className={members.some(m => selectedMemberIds.includes(m.id) && m.hasCompletedAssessment)
                                ? undefined
                                : "bg-muted text-muted-foreground hover:bg-muted/80"}
                              data-testid="button-confirm-bulk-detach"
                            >
                              {t('orgs.removalDetachBtn')}
                            </AlertDialogAction>
                            <AlertDialogAction 
                              onClick={() => bulkDeleteMutation.mutate({ memberIds: selectedMemberIds, disposition: 'erase' })}
                              className="bg-destructive hover:bg-destructive/90"
                              data-testid="button-confirm-bulk-delete"
                            >
                              {/* Its own string, not orgs.removalEraseBtn. That one says
                                  "the record", singular, which is the per-student dialog's
                                  sentence; this button destroys a whole selection at once and
                                  has to say so. The bare orgs.delete it used before was the
                                  vaguest label in the pair, on the action with the larger
                                  blast radius. */}
                              {t('orgs.removalEraseBulkBtn')}
                            </AlertDialogAction>
                          </AlertDialogFooter>
                        </AlertDialogContent>
                      </AlertDialog>
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => setSelectedMemberIds([])}
                        data-testid="button-clear-selection"
                      >
                        {t('orgs.deselectAll')}
                      </Button>
                    </div>
                  )}
                  <Dialog open={isBulkResetResultsModalOpen} onOpenChange={setIsBulkResetResultsModalOpen}>
                    <DialogContent className="max-w-2xl max-h-[80vh] overflow-y-auto">
                      <DialogHeader>
                        <DialogTitle>{t('orgs.bulkPasswordResetComplete')}</DialogTitle>
                        <DialogDescription>
                          {t('orgs.newPasswordDesc')}
                        </DialogDescription>
                      </DialogHeader>
                      <div className="space-y-2">
                        {bulkResetResults.map((result, index) => (
                          <div key={index} className={`p-3 rounded-md border ${result.success ? 'bg-green-50 dark:bg-green-900/20 border-green-200 dark:border-green-800' : 'bg-red-50 dark:bg-red-900/20 border-red-200 dark:border-red-800'}`}>
                            {result.success ? (
                              <div className="flex justify-between items-center">
                                <span className="font-medium">{result.username}</span>
                                <code className="bg-muted px-2 py-1 rounded text-sm">{result.newPassword}</code>
                              </div>
                            ) : (
                              <div className="text-red-600 dark:text-red-400">
                                {result.username || result.userId}: {result.error}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                      <div className="flex justify-end gap-2 mt-4">
                        <Button
                          variant="outline"
                          onClick={() => {
                            const text = bulkResetResults
                              .filter(r => r.success)
                              .map(r => `${r.username}: ${r.newPassword}`)
                              .join('\n');
                            navigator.clipboard.writeText(text);
                            toast({ title: t('orgs.copiedCredentialsTitle'), description: t('orgs.credentialsCopiedClipboard') });
                          }}
                          data-testid="button-copy-bulk-credentials"
                        >
                          {t('orgs.copyToClipboardBtn')}
                        </Button>
                        <Button onClick={() => setIsBulkResetResultsModalOpen(false)} data-testid="button-close-bulk-results">
                          {t('orgs.closeBtn')}
                        </Button>
                      </div>
                    </DialogContent>
                  </Dialog>
                  <Dialog open={isBulkUploadDialogOpen} onOpenChange={setIsBulkUploadDialogOpen}>
                    <DialogTrigger asChild>
                      <Button variant="outline" size="sm" disabled={enrolmentBlocked} data-testid="button-bulk-upload">
                        <Upload className="w-4 h-4 me-2" />
                        {t('orgs.bulkUpload')}
                      </Button>
                    </DialogTrigger>
                    <DialogContent className="max-w-2xl">
                      <BulkUploadForm 
                        organizationId={selectedOrg.id}
                        onSuccess={() => {
                          setIsBulkUploadDialogOpen(false);
                          queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', selectedOrgId, 'members'] });
                          queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
                        }}
                      />
                    </DialogContent>
                  </Dialog>
                  <Dialog open={isCreateMemberDialogOpen} onOpenChange={setIsCreateMemberDialogOpen}>
                    <DialogTrigger asChild>
                      <Button size="sm" disabled={enrolmentBlocked} data-testid="button-create-member">
                        <Plus className="w-4 h-4 me-2" />
                        {t('orgs.addStudent')}
                      </Button>
                    </DialogTrigger>
                    <DialogContent>
                      <CreateMemberForm 
                        organizationId={selectedOrg.id}
                        onSuccess={() => {
                          setIsCreateMemberDialogOpen(false);
                          queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', selectedOrgId, 'members'] });
                          queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
                        }}
                      />
                    </DialogContent>
                  </Dialog>
                </div>
                {/* WHY THE DISABLED BUTTONS ARE DISABLED. A disabled control with
                    no reason beside it reads as a broken page; this is the
                    reason, and it is next to the controls rather than in a
                    tooltip because a disabled button swallows the hover that
                    would open one. The link points at the card that unblocks
                    it — it is directly above on this same page, which is what
                    the string already says. */}
                {enrolmentBlocked && (
                  <div
                    className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-3 text-sm"
                    data-testid="notice-enrolment-blocked"
                  >
                    <AlertTriangle className="w-4 h-4 mt-0.5 text-amber-600 shrink-0" />
                    <p>
                      {t('orgs.consentBlocked')}{" "}
                      <button
                        type="button"
                        onClick={scrollToConsentCard}
                        className="text-primary hover:underline font-semibold"
                        data-testid="button-goto-consent"
                      >
                        {t('orgs.consentTitle')}
                      </button>
                    </p>
                  </div>
                )}
              </CardHeader>
              <CardContent>
                {membersLoading ? (
                  <p className="text-sm text-muted-foreground text-center py-8">{t('orgs.loading')}</p>
                ) : members.length === 0 ? (
                  <div className="text-center py-8">
                    <StickyNote color="purple" rotation="-2" className="mx-auto">
                      <Users className="w-8 h-8 mx-auto mb-2 text-muted-foreground" />
                      <p className="text-sm text-muted-foreground">{t('orgs.noMembers')}</p>
                      <p className="text-xs text-muted-foreground mt-1">{t('orgs.rosterDesc')}</p>
                    </StickyNote>
                  </div>
                ) : filteredMembers.length === 0 ? (
                  <div className="text-center py-8">
                    <p className="text-sm text-muted-foreground">{t('orgs.noMembersFilter')}</p>
                    <Button 
                      variant="ghost" 
                      onClick={() => { setRoleFilter("all"); setStatusFilter("all"); }}
                      className="mt-2 text-primary"
                    >
                      {t('orgs.deselectAll')}
                    </Button>
                  </div>
                ) : (
                  <div className="rounded-md border overflow-x-auto">
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead className="w-12">
                            <Checkbox
                              checked={selectableMembers.length > 0 && selectedMemberIds.length === selectableMembers.length}
                              onCheckedChange={toggleAllMembers}
                              disabled={selectableMembers.length === 0}
                              data-testid="checkbox-select-all"
                            />
                          </TableHead>
                          <TableHead>{t('orgs.name')}</TableHead>
                          <TableHead>{t('orgs.username')}</TableHead>
                          <TableHead>{t('orgs.gender')}</TableHead>
                          {/* AGE, DERIVED — never the date of birth itself. A DOB
                              column would put every student's birth date on one
                              screen, which is the shape that leaks by screenshot
                              and screen-share; an age is what an admin scanning a
                              roster actually needs. See the step-4 recon §6. */}
                          <TableHead>{t('orgs.age')}</TableHead>
                          <TableHead>{t('orgs.grade')}</TableHead>
                          <TableHead>{t('orgs.studentId')}</TableHead>
                          <TableHead>{t('orgs.status')}</TableHead>
                          {!selectedOrg.isUnlimitedLicenses && <TableHead>{t('orgs.licenceCol')}</TableHead>}
                          <TableHead className="text-right">{t('orgs.actions')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {filteredMembers.map((member) => (
                          <TableRow key={member.id} data-testid={`member-row-${member.id}`}>
                            <TableCell>
                              <Checkbox
                                checked={selectedMemberIds.includes(member.id)}
                                onCheckedChange={() => toggleMember(member.id)}
                                disabled={member.isLocked || member.role === 'admin'}
                                data-testid={`checkbox-member-${member.id}`}
                              />
                            </TableCell>
                            <TableCell className="font-medium">
                              {memberDisplayName(member)}
                            </TableCell>
                            <TableCell>{member.user.username}</TableCell>
                            <TableCell>{member.studentGender === 'male' ? t('orgs.maleOption') : member.studentGender === 'female' ? t('orgs.femaleOption') : '-'}</TableCell>
                            {/* Derived against today, not stored. This is the
                                roster's live view of how old a student is now,
                                which is a different question from assessments.age
                                — that one is a snapshot taken when the assessment
                                was created and must not be recomputed. '-' covers
                                the rows that predate the column and have no date
                                of birth yet, and the admin rows, which never have
                                one. */}
                            <TableCell>{ageOnDate(member.dateOfBirth, toDateOnlyString(new Date())) ?? '-'}</TableCell>
                            {/* The stored value is "grade10"; the roster printed it raw. */}
                            <TableCell>{member.grade ? t('orgs.gradeLabelN', { n: String(member.grade).replace(/^grade/i, '') }) : '-'}</TableCell>
                            <TableCell>{member.studentId || '-'}</TableCell>
                            <TableCell>
                              <div className="flex gap-1 flex-wrap">
                                {member.repeatAllowed && (
                                  <Badge variant="outline" className="text-xs" data-testid={`badge-repeat-${member.id}`}>
                                    <RotateCcw className="w-3 h-3 me-1" />
                                    {t('orgs.repeatAllowedLabel')}
                                  </Badge>
                                )}
                                {member.isLocked && (
                                  <Badge variant="secondary" className="text-xs">
                                    <Lock className="w-3 h-3 me-1" />
                                    {t('orgs.lockedLabel')}
                                  </Badge>
                                )}
                                {(() => {
                                  const status = getMemberStatus(member, t);
                                  return (
                                    <Badge 
                                      variant={status.variant} 
                                      className="text-xs"
                                      title={status.description}
                                    >
                                      {member.role === 'admin' && <Shield className="w-3 h-3 mr-1" />}
                                      {status.label}
                                    </Badge>
                                  );
                                })()}
                              </div>
                            </TableCell>
                            {!selectedOrg.isUnlimitedLicenses && (
                              <TableCell data-testid={`cell-licence-${member.id}`}>
                                {member.role === 'student' ? (() => {
                                  const st = licenceState(member);
                                  return (
                                    <Badge variant={st === 'allocated' ? 'default' : st === 'used' ? 'secondary' : 'outline'} className="text-xs">
                                      {t(st === 'allocated' ? 'orgs.licenceAllocated' : st === 'used' ? 'orgs.licenceUsed' : 'orgs.licenceNone')}
                                    </Badge>
                                  );
                                })() : '-'}
                              </TableCell>
                            )}
                            <TableCell className="text-right">
                              <MemberActions member={member} organizationId={selectedOrg.id} unlimited={!!selectedOrg.isUnlimitedLicenses} />
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </CardContent>
            </Card>

            {/* Contribute Questions Section - Only for org_admin */}
            {user?.accountType === 'org_admin' && (
              <Card>
                <CardHeader>
                  <div className="flex items-center gap-3">
                    <Gift className="w-6 h-6 text-primary" />
                    <div>
                      <CardTitle>{t('orgs.contributeTab')}</CardTitle>
                      <CardDescription>{t('contributions.submitFirst')}</CardDescription>
                    </div>
                  </div>
                </CardHeader>
                <CardContent>
                  <ContributeQuestions />
                </CardContent>
              </Card>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function CreateOrganizationForm({ onSuccess }: { onSuccess: () => void }) {
  const { toast } = useToast();
  const { t } = useTranslation('admin');
  const [formData, setFormData] = useState({
    organizationName: "",
    totalLicenses: 50,
    isUnlimitedLicenses: false,
    // Required by POST /api/superadmin/organizations/create-with-admin. Was
    // the "none" sentinel; a required field has no "none".
    countryId: "" as string,
    curriculum: "" as string,
    adminFirstName: "",
    adminLastName: "",
    adminEmail: "",
    adminUsername: "",
  });
  const [createdCredentials, setCreatedCredentials] = useState<{
    username: string;
    password: string;
    organizationName: string;
  } | null>(null);

  const { data: countries = [] } = useQuery<Country[]>({
    queryKey: ['/api/countries'],
  });

  const selectedCountry = countries.find(c => c.id === formData.countryId);
  const availableCurricula = selectedCountry?.curricula || [];

  const mutation = useMutation({
    mutationFn: async (data: typeof formData) => {
      const payload = {
        organizationName: data.organizationName,
        totalLicenses: data.totalLicenses,
        isUnlimitedLicenses: data.isUnlimitedLicenses,
        countryId: data.countryId,
        curriculum: data.curriculum,
        adminFirstName: data.adminFirstName,
        adminLastName: data.adminLastName,
        adminEmail: data.adminEmail || undefined,
        adminUsername: data.adminUsername || undefined,
      };
      return apiRequest('POST', '/api/superadmin/organizations/create-with-admin', payload);
    },
    onSuccess: async (response) => {
      const result = await response.json();
      setCreatedCredentials({
        username: result.admin.credentials.username,
        password: result.admin.credentials.password,
        organizationName: result.organization.name,
      });
      toast({ title: t('superadmin.success'), description: t('orgs.schoolCreatedAndAdminSuccess') });
    },
    onError: (error: Error) => {
      toast({ title: t('superadmin.error'), description: serverErrorMessage(error) || t('orgs.schoolCreatedError'), variant: "destructive" });
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    mutation.mutate(formData);
  };

  const handleCopyCredentials = () => {
    if (createdCredentials) {
      const text = `${t('orgs.orgSchoolNameLabel')}: ${createdCredentials.organizationName}\n${t('orgs.orgAdminUsernameLabel')}: ${createdCredentials.username}\n${t('orgs.orgAdminPasswordLabel')}: ${createdCredentials.password}`;
      navigator.clipboard.writeText(text);
      toast({ title: t('orgs.copiedCredentialsTitle'), description: t('orgs.credentialsCopiedClipboard') });
    }
  };

  const handleDownloadCredentials = () => {
    if (createdCredentials) {
      const content = `${t('orgs.credFileTitleAdmin')}
${t('orgs.credFileSeparator')}

${t('orgs.orgSchoolNameLabel')}: ${createdCredentials.organizationName}
${t('orgs.orgAdminUsernameLabel')}: ${createdCredentials.username}
${t('orgs.orgAdminPasswordLabel')}: ${createdCredentials.password}

${t('orgs.loginUrlLabel')}: ${window.location.origin}/student-login

${t('orgs.credFileImportant')}
`;
      const blob = new Blob([content], { type: 'text/plain' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `${createdCredentials.organizationName.replace(/\s+/g, '_')}_admin_credentials.txt`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      toast({ title: t('orgs.downloadedTitle'), description: t('orgs.credentialsFileDownloaded') });
    }
  };

  if (createdCredentials) {
    return (
      <div className="space-y-4">
        <DialogHeader>
          <DialogTitle>{t('orgs.schoolCreatedTitle')}</DialogTitle>
          <DialogDescription>
            {t('orgs.schoolCreatedTitleDesc')}
          </DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border p-4 bg-muted/50 space-y-3">
          <div>
            <Label className="text-xs text-muted-foreground">{t('orgs.orgSchoolNameLabel')}</Label>
            <p className="font-medium">{createdCredentials.organizationName}</p>
          </div>
          <div>
            <Label className="text-xs text-muted-foreground">{t('orgs.orgAdminUsernameLabel')}</Label>
            <p className="font-mono font-medium">{createdCredentials.username}</p>
          </div>
          <div>
            <Label className="text-xs text-muted-foreground">{t('orgs.orgAdminPasswordLabel')}</Label>
            <p className="font-mono font-medium text-primary">{createdCredentials.password}</p>
          </div>
        </div>

        <div className="flex justify-end gap-2 pt-4">
          <Button variant="outline" onClick={handleDownloadCredentials} data-testid="button-download-credentials">
            <Download className="w-4 h-4 mr-2" />
            {t('orgs.downloadBtn')}
          </Button>
          <Button variant="outline" onClick={handleCopyCredentials} data-testid="button-copy-credentials">
            {t('orgs.copyCredentials')}
          </Button>
          <Button onClick={onSuccess} data-testid="button-done">
            {t('orgs.doneBtn')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t('orgs.createSchoolFormTitle')}</DialogTitle>
        <DialogDescription>
          {t('orgs.createSchoolFormDesc')}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div>
          <Label htmlFor="org-name">{t('orgs.schoolNameRequired')}</Label>
          <Input
            id="org-name"
            value={formData.organizationName}
            onChange={(e) => setFormData(f => ({ ...f, organizationName: e.target.value }))}
            required
            placeholder={t('orgs.schoolNamePlaceholder')}
            data-testid="input-org-name"
          />
        </div>

        <div className="flex items-center justify-between rounded-lg border p-4">
          <div className="space-y-0.5">
            <Label htmlFor="unlimited-licenses" className="text-base">{t('orgs.unlimitedLicensesToggle')}</Label>
            <p className="text-sm text-muted-foreground">
              {t('orgs.unlimitedLicensesToggleDesc')}
            </p>
          </div>
          <Switch
            id="unlimited-licenses"
            checked={formData.isUnlimitedLicenses}
            onCheckedChange={(checked) => setFormData(f => ({ ...f, isUnlimitedLicenses: checked }))}
            data-testid="switch-unlimited-licenses"
          />
        </div>

        {!formData.isUnlimitedLicenses && (
          <div>
            <Label htmlFor="total-licenses">{t('orgs.totalLicensesRequired')}</Label>
            <Input
              id="total-licenses"
              type="number"
              min="1"
              value={formData.totalLicenses}
              onChange={(e) => setFormData(f => ({ ...f, totalLicenses: parseInt(e.target.value) }))}
              required
              data-testid="input-total-licenses"
            />
          </div>
        )}

        <div>
          <Label htmlFor="org-country">{t('orgs.countryRequired')}</Label>
          <Select 
            value={formData.countryId} 
            onValueChange={(value) => setFormData(f => ({ ...f, countryId: value, curriculum: "" }))}
          >
            <SelectTrigger id="org-country" data-testid="select-org-country">
              <SelectValue placeholder={t('orgs.selectCountryReq')} />
            </SelectTrigger>
            <SelectContent>
              {countries.map((country) => (
                <SelectItem key={country.id} value={country.id}>
                  {country.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <p className="text-xs text-muted-foreground mt-1">
            {t('orgs.defaultCountryHint')}
          </p>
        </div>

        {formData.countryId && availableCurricula.length === 0 && (
          <p className="text-xs text-destructive" data-testid="error-org-no-curricula">
            {t('orgs.countryNoCurricula')}
          </p>
        )}

        {formData.countryId && availableCurricula.length > 0 && (
          <div>
            <Label htmlFor="org-curriculum">{t('orgs.schoolCurriculumLabel')}</Label>
            <Select 
              value={formData.curriculum} 
              onValueChange={(value) => setFormData(f => ({ ...f, curriculum: value }))}
            >
              <SelectTrigger id="org-curriculum" data-testid="select-org-curriculum">
                <SelectValue placeholder={t('orgs.selectCurriculumOpt')} />
              </SelectTrigger>
              <SelectContent>
                {availableCurricula.map((curriculum) => (
                  <SelectItem key={curriculum} value={curriculum}>
                    {curriculum}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground mt-1">
              {t('orgs.curriculumHint')}
            </p>
          </div>
        )}

        <Separator />

        <div>
          <h4 className="font-medium mb-3">{t('orgs.schoolAdminSection')}</h4>
          <p className="text-sm text-muted-foreground mb-4">
            {t('orgs.schoolAdminSectionDesc')}
          </p>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <Label htmlFor="admin-first-name">{t('orgs.firstNameRequired')}</Label>
              <Input
                id="admin-first-name"
                value={formData.adminFirstName}
                onChange={(e) => setFormData(f => ({ ...f, adminFirstName: e.target.value }))}
                required
                data-testid="input-admin-first-name"
              />
            </div>
            <div>
              <Label htmlFor="admin-last-name">{t('orgs.lastNameRequired')}</Label>
              <Input
                id="admin-last-name"
                value={formData.adminLastName}
                onChange={(e) => setFormData(f => ({ ...f, adminLastName: e.target.value }))}
                required
                data-testid="input-admin-last-name"
              />
            </div>
          </div>

          <div className="mt-3">
            <Label htmlFor="admin-email">{t('orgs.emailOptionalLabel')}</Label>
            <Input
              id="admin-email"
              type="email"
              value={formData.adminEmail}
              onChange={(e) => setFormData(f => ({ ...f, adminEmail: e.target.value }))}
              placeholder={t('superadmin.adminEmailPlaceholder')}
              data-testid="input-admin-email"
            />
            {validateEmail(formData.adminEmail) && (
              <p className="text-xs text-destructive mt-1">{validateEmail(formData.adminEmail)}</p>
            )}
          </div>

          <div className="mt-3">
            <Label htmlFor="admin-username">{t('orgs.usernameOptionalLabel')}</Label>
            <Input
              id="admin-username"
              value={formData.adminUsername}
              onChange={(e) => setFormData(f => ({ ...f, adminUsername: e.target.value }))}
              placeholder={t('orgs.usernameLeavePlaceholder')}
              data-testid="input-admin-username"
            />
            <p className="text-xs text-muted-foreground mt-1">
              {t('orgs.usernameGeneratedHint')}
            </p>
          </div>
        </div>
      </div>

      <div className="flex justify-end gap-2 pt-4">
        <Button type="submit" disabled={mutation.isPending || !formData.countryId || !formData.curriculum || !!validateEmail(formData.adminEmail)} data-testid="button-submit-school">
          {mutation.isPending ? t('orgs.creatingSchool') : t('orgs.createSchoolFormBtn')}
        </Button>
      </div>
    </form>
  );
}

function EditOrganizationForm({ organization, studentCount, onSuccess }: { organization: Organization; studentCount: number | undefined; onSuccess: () => void }) {
  const { toast } = useToast();
  const { t } = useTranslation('admin');
  const [formData, setFormData] = useState({
    name: organization.name,
    logoUrl: organization.logoUrl || "",
    // "" not "none": the PATCH endpoint refuses to clear either field once set
    // (admin.routes.ts), so there is no "none" to offer. An empty value here
    // means "this school never had one" and is simply omitted from the payload.
    countryId: organization.countryId || "",
    curriculum: organization.curriculum || "",
  });
  const [logoInputMode, setLogoInputMode] = useState<"url" | "upload">("url");
  const [isUploading, setIsUploading] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const { data: countries = [] } = useQuery<Country[]>({
    queryKey: ['/api/countries'],
  });

  const selectedCountry = countries.find(c => c.id === formData.countryId);
  const availableCurricula = selectedCountry?.curricula || [];

  // The PATCH endpoint refuses to CHANGE either field once the school has
  // students — the quiz bank is curriculum-scoped and every existing assessment
  // records the curriculum it was drawn under. Only a school that already has
  // the field set is locked: filling in a blank one stays open, which is how an
  // unconfigured school is made usable.
  //
  // An unknown count (undefined — the members query has not resolved) locks too.
  // The disable exists to tell the admin the rule BEFORE they pick a new
  // curriculum; defaulting to editable would invert that, letting them make a
  // change and learn from a 400 that it was never allowed. Failing safe costs at
  // most a moment of a select being disabled on a school that turns out to have
  // no students.
  const countUnknown = studentCount === undefined;
  const countryLocked = (countUnknown || studentCount > 0) && !!organization.countryId;
  const curriculumLocked = (countUnknown || studentCount > 0) && !!organization.curriculum;

  const mutation = useMutation({
    mutationFn: async (data: typeof formData) => {
      const payload = {
        name: data.name,
        logoUrl: data.logoUrl === "" ? null : data.logoUrl,
        // undefined, not null — null is a clear, which the endpoint rejects.
        // Omitting leaves an as-yet-unconfigured school untouched.
        countryId: data.countryId || undefined,
        curriculum: data.curriculum || undefined,
      };
      return apiRequest('PATCH', `/api/admin/organizations/${organization.id}`, payload);
    },
    onSuccess: () => {
      toast({ title: t('superadmin.success'), description: t('orgs.schoolUpdateSuccess') });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
      onSuccess();
    },
    onError: (error: unknown) => {
      // Was arg-less, so the 400 from the PATCH endpoint (a18343b) rendered as
      // "failed to update" with no reason.
      toast({ title: t('superadmin.error'), description: serverErrorMessage(error) || t('orgs.schoolUpdateError'), variant: "destructive" });
    },
  });

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Validate file type
    const allowedTypes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/svg+xml'];
    if (!allowedTypes.includes(file.type)) {
      toast({ title: t('superadmin.error'), description: t('orgs.logoTypeError'), variant: "destructive" });
      return;
    }

    // Validate file size (5MB max)
    if (file.size > 5 * 1024 * 1024) {
      toast({ title: t('superadmin.error'), description: t('orgs.logoSizeError'), variant: "destructive" });
      return;
    }

    setIsUploading(true);
    try {
      const formDataUpload = new FormData();
      formDataUpload.append('logo', file);

      const response = await fetch(`/api/admin/organizations/${organization.id}/logo`, {
        method: 'POST',
        body: formDataUpload,
        credentials: 'include',
      });

      if (!response.ok) {
        const error = await response.json();
        throw new Error(error.message || 'Upload failed');
      }

      const result = await response.json();
      setFormData(f => ({ ...f, logoUrl: result.logoUrl }));
      toast({ title: t('superadmin.success'), description: t('orgs.logoUploadSuccess') });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
    } catch (error: unknown) {
      // serverErrorMessage for the ?? and the markup/length guard. The throw
      // above hands this catch a clean sentence, but it is not the only thing
      // that lands here: `await response.json()` on the line before it throws a
      // SyntaxError when the error body is not JSON, which is live on a 5MB
      // upload — a proxy's HTML 502 or a body-size 413 both arrive that way. The
      // old || put whatever the browser called that straight into the toast and
      // made t('orgs.logoUploadError') unreachable.
      toast({ title: t('superadmin.error'), description: serverErrorMessage(error) ?? t('orgs.logoUploadError'), variant: "destructive" });
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    mutation.mutate(formData);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t('orgs.editSchoolTitle')}</DialogTitle>
        <DialogDescription>
          {t('orgs.editSchoolDesc')}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div>
          <Label htmlFor="edit-org-name">{t('orgs.schoolNameReqLabel')}</Label>
          <Input
            id="edit-org-name"
            value={formData.name}
            onChange={(e) => setFormData(f => ({ ...f, name: e.target.value }))}
            required
            placeholder={t('orgs.schoolNamePlaceholder')}
            data-testid="input-edit-org-name"
          />
        </div>

        <div>
          <Label>{t('orgs.logoOptionalLabel')}</Label>
          <div className="flex gap-2 mt-1 mb-2">
            <Button
              type="button"
              variant={logoInputMode === "url" ? "default" : "outline"}
              size="sm"
              onClick={() => setLogoInputMode("url")}
              data-testid="button-logo-url-mode"
            >
              <LinkIcon className="h-4 w-4 mr-1" />
              {t('orgs.urlModeBtn')}
            </Button>
            <Button
              type="button"
              variant={logoInputMode === "upload" ? "default" : "outline"}
              size="sm"
              onClick={() => setLogoInputMode("upload")}
              data-testid="button-logo-upload-mode"
            >
              <Upload className="h-4 w-4 mr-1" />
              {t('orgs.uploadModeBtn')}
            </Button>
          </div>

          {logoInputMode === "url" ? (
            <>
              <Input
                id="edit-org-logo"
                value={formData.logoUrl}
                onChange={(e) => setFormData(f => ({ ...f, logoUrl: e.target.value }))}
                placeholder={t('orgs.logoUrlPlaceholder')}
                data-testid="input-edit-org-logo"
              />
              <p className="text-xs text-muted-foreground mt-1">
                {t('orgs.logoUrlHint')}
              </p>
            </>
          ) : (
            <>
              <div className="flex gap-2">
                <Input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
                  onChange={handleFileUpload}
                  disabled={isUploading}
                  className="flex-1"
                  data-testid="input-upload-logo"
                />
              </div>
              <p className="text-xs text-muted-foreground mt-1">
                {t('orgs.uploadLogoHint')}
              </p>
              {isUploading && (
                <p className="text-xs text-primary mt-1">{t('orgs.uploadingLogo')}</p>
              )}
            </>
          )}

          {formData.logoUrl && (
            <div className="mt-3 p-3 border rounded-lg bg-muted/30">
              <div className="flex items-center justify-between mb-2">
                <p className="text-xs text-muted-foreground">{t('orgs.logoPreviewLabel')}</p>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => setFormData(f => ({ ...f, logoUrl: "" }))}
                  className="h-6 px-2 text-xs"
                  data-testid="button-remove-logo"
                >
                  <X className="h-3 w-3 mr-1" />
                  {t('orgs.removeLogoBtn')}
                </Button>
              </div>
              <img 
                src={formData.logoUrl} 
                alt="Logo preview" 
                className="h-16 w-auto object-contain"
                onError={(e) => {
                  e.currentTarget.style.display = 'none';
                }}
              />
            </div>
          )}
        </div>

        <div>
          <Label htmlFor="edit-org-country">{t('orgs.defaultCountryLabel')}</Label>
          {/* Country is NOT optional, whatever the old label said: schoolSetupGate
              refuses every enrolment until country and curriculum are both set,
              so a school labelled "(Optional)" here is one a buyer leaves blank
              and then cannot use. The hint says what the gate does rather than
              only marking the field. */}
          <Select 
            value={formData.countryId} 
            onValueChange={(value) => setFormData(f => ({ ...f, countryId: value, curriculum: "" }))}
            disabled={countryLocked}
          >
            <SelectTrigger id="edit-org-country" data-testid="select-edit-org-country">
              <SelectValue placeholder={t('orgs.selectCountryReq')} />
            </SelectTrigger>
            <SelectContent>
              {countries.map((country) => (
                <SelectItem key={country.id} value={country.id}>
                  {country.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          {/* Shown while either gate is unmet, so the consequence is on screen
              at the moment it can be fixed — not discovered later as a 409 the
              school admin cannot interpret. */}
          {(!formData.countryId || !formData.curriculum) && (
            <p className="text-xs text-muted-foreground mt-1.5" data-testid="note-edit-org-setup-required">
              {t('orgs.countryGateHint')}
            </p>
          )}
        </div>

        {/* Said rather than merely done: a select that will not open reads as a
            bug unless the reason is on screen. The unknown-count wording states
            the rule without a number — claiming one we do not have would be
            worse than admitting the check is still running. */}
        {(countryLocked || curriculumLocked) && (
          <p className="text-xs text-muted-foreground" data-testid="note-edit-org-curriculum-locked">
            {countUnknown
              ? t('orgs.curriculumLockedChecking')
              : t('orgs.curriculumLockedNote', { n: studentCount })}
          </p>
        )}

        {formData.countryId && availableCurricula.length === 0 && (
          <p className="text-xs text-destructive" data-testid="error-edit-org-no-curricula">
            {t('orgs.countryNoCurricula')}
          </p>
        )}

        {formData.countryId && availableCurricula.length > 0 && (
          <div>
            <Label htmlFor="edit-org-curriculum">{t('orgs.schoolCurriculumLabel')}</Label>
            <Select 
              value={formData.curriculum} 
              onValueChange={(value) => setFormData(f => ({ ...f, curriculum: value }))}
              disabled={curriculumLocked}
            >
              <SelectTrigger id="edit-org-curriculum" data-testid="select-edit-org-curriculum">
                <SelectValue placeholder={t('orgs.selectCurriculumOpt')} />
              </SelectTrigger>
              <SelectContent>
                {availableCurricula.map((curriculum) => (
                  <SelectItem key={curriculum} value={curriculum}>
                    {curriculum}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <p className="text-xs text-muted-foreground mt-1">
              {t('orgs.curriculumHint')}
            </p>
          </div>
        )}
      </div>

      <div className="flex justify-end gap-2 pt-4">
        {/* A country with no curriculum selected would leave the school paired
            with whatever curriculum the PREVIOUS country had — changing country
            resets curriculum to "", and an omitted curriculum is not written,
            so the stale one would survive. Block that pairing rather than save
            it. A school with no country at all is left alone: this form must
            still be usable to edit the name or logo of an unconfigured school. */}
        <Button
          type="submit"
          disabled={
            mutation.isPending ||
            isUploading ||
            (!!formData.countryId && availableCurricula.length === 0) ||
            (!!formData.countryId && availableCurricula.length > 0 && !formData.curriculum)
          }
          data-testid="button-submit-edit-school"
        >
          {mutation.isPending ? t('orgs.updatingSchool') : t('orgs.updateSchoolBtn')}
        </Button>
      </div>
    </form>
  );
}

/**
 * Grade and gender pickers, shared by the create and edit student forms.
 *
 * Extracted when the edit form arrived: these are the two fields the
 * organization_members CHECK requires alongside the name, so both forms must
 * offer exactly the same options and both must gate on them. Two copies of the
 * grade list is how "8" and "grade8" both ended up in the column.
 *
 * Presentational: the caller owns the value, the error string and the clearing
 * of that error. Test ids derive from `id` so each form's controls stay
 * individually addressable.
 */
/**
 * The `min`/`max` a native date input should carry for a student's date of
 * birth, as 'YYYY-MM-DD'.
 *
 * Derived from the SAME two constants the server validates against
 * (shared/dateOfBirth.ts), so the picker's range and the 400 the admin would
 * otherwise get can never disagree. The oldest allowed birth date is the one
 * that makes a student exactly MAX_STUDENT_AGE_YEARS today, and the newest makes
 * them exactly MIN_STUDENT_AGE_YEARS.
 *
 * Uses the browser's clock, which belongs to the admin and is therefore not
 * trusted for anything: this only narrows a picker. validateDateOfBirth re-runs
 * the same bounds against the server's own date on arrival, so a wrong client
 * clock costs a confusing picker range, never an accepted value.
 *
 * Constructs a Date only to shift the YEAR, then goes straight back to a string
 * via the shared helper — the month and day are carried across untouched, so
 * there is no instant arithmetic for a timezone to move.
 */
function dateOfBirthInputBounds(): { min: string; max: string } {
  const today = new Date();
  const shiftYears = (years: number) => {
    const d = new Date(Date.UTC(today.getUTCFullYear() - years, today.getUTCMonth(), today.getUTCDate()));
    return toDateOnlyString(d);
  };
  return { min: shiftYears(MAX_STUDENT_AGE_YEARS), max: shiftYears(MIN_STUDENT_AGE_YEARS) };
}

/**
 * The student's date of birth, shared by the create and edit student forms.
 *
 * Extracted for the same reason GradeSelect and GenderSelect were: both forms
 * must offer the same control, gate on it the same way, and — new here — derive
 * the confirmation age identically. Two copies of an age derivation is how the
 * create form and the edit form come to disagree about how old a student is.
 *
 * A NATIVE date input, not a Radix control, and that is the point: it is a real
 * form element, so `required`, `min` and `max` are enforced by the browser
 * before a submit handler sees anything, and the admin gets the platform's own
 * picker and locale-appropriate entry. The Selects beside it can do none of
 * that, which is why they need an explicit gate.
 *
 * The value is 'YYYY-MM-DD' — the input type's own wire format, which is exactly
 * what shared/dateOfBirth.ts and the date column expect. No parsing, no Date, no
 * timezone, at any point between this field and Postgres.
 *
 * Presentational, like its two siblings: the caller owns the value, the error
 * string and the clearing of that error.
 */
function DateOfBirthField({ id, value, onChange, error }: {
  id: string;
  value: string;
  onChange: (value: string) => void;
  error?: string;
}) {
  const { t } = useTranslation('admin');
  const bounds = dateOfBirthInputBounds();

  // The age the entered date implies TODAY, or null when there is nothing worth
  // showing. Echoed back because the one error this input is really exposed to
  // is a WRONG YEAR, and a wrong year is invisible in a date string and glaring
  // as an age: 2001-03-14 looks entirely plausible sitting in an input, "Age
  // today: 25" does not. min/max catch a year outside the band; nothing else
  // catches 2008 typed for 2011, which would silently produce a wrong derived
  // age on every assessment that student ever takes.
  //
  // "TODAY" IS IN THE LABEL AND MUST STAY THERE. The age that ends up in the
  // record is the age at ASSESSMENT time, derived then, which can be months
  // later and a year higher. A bare "Age: 15" next to a field whose whole
  // purpose is assessment-time age quietly promises the wrong number.
  //
  // Null while the value is unparseable or out of band, so this stays a
  // confirmation and not a second error channel: those cases already have the
  // browser's validation and then the server's sentence, and a half-typed year
  // would otherwise flicker "Age today: 1" as the admin types.
  const derivedAge = (() => {
    const age = ageOnDate(value, toDateOnlyString(new Date()));
    if (age === null) return null;
    if (age < MIN_STUDENT_AGE_YEARS || age > MAX_STUDENT_AGE_YEARS) return null;
    return age;
  })();

  return (
    <div>
      <Label htmlFor={id}>{t('orgs.dateOfBirthRequired')}</Label>
      <Input
        id={id}
        type="date"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        required
        // min/max come from the shared bounds rather than literals so the picker
        // refuses out-of-band years for the same reason and by the same numbers
        // the server's 400 would. They are computed against the BROWSER's clock,
        // which is the admin's and is not trustworthy — that is fine, because
        // this only narrows the picker, and validateDateOfBirth re-checks the
        // value against the SERVER's date once it arrives. A skewed client clock
        // can cost a confusing picker range, never an accepted value.
        min={bounds.min}
        max={bounds.max}
        data-testid={`input-${id}`}
      />
      <p className="text-xs text-muted-foreground mt-1">
        {t('orgs.dateOfBirthHint')}
      </p>
      {derivedAge !== null && (
        <p className="text-xs text-muted-foreground mt-1" data-testid={`text-age-${id}`}>
          {t('orgs.dateOfBirthAgeToday', { age: derivedAge })}
        </p>
      )}
      {error && (
        <p className="text-xs text-destructive mt-1" data-testid={`error-${id}`}>{error}</p>
      )}
    </div>
  );
}

function GradeSelect({ id, value, onValueChange, error }: {
  id: string;
  value: string;
  onValueChange: (value: string) => void;
  error?: string;
}) {
  const { t } = useTranslation('admin');
  return (
    <div>
      <Label htmlFor={id}>{t('orgs.gradeRequired')}</Label>
      <Select value={value} onValueChange={onValueChange}>
        <SelectTrigger id={id} data-testid={`select-${id}`}>
          <SelectValue placeholder={t('orgs.selectGradeOpt')} />
        </SelectTrigger>
        <SelectContent>
          {/* Values are canonical ('grade8'…'grade12'); the label keeps the
              bare number. This select used to emit "8"…"12", which is how a
              second grade format entered organization_members. */}
          {SCHOOL_GRADES.map(g => (
            <SelectItem key={g} value={g}>{t('orgs.gradeItemN', { n: gradeToNumber(g) })}</SelectItem>
          ))}
        </SelectContent>
      </Select>
      {error && (
        <p className="text-xs text-destructive mt-1" data-testid={`error-${id}`}>{error}</p>
      )}
    </div>
  );
}

function GenderSelect({ id, value, onValueChange, error }: {
  id: string;
  value: string;
  onValueChange: (value: string) => void;
  error?: string;
}) {
  const { t } = useTranslation('admin');
  return (
    <div>
      <Label htmlFor={id}>{t('orgs.genderRequired')}</Label>
      <Select value={value} onValueChange={onValueChange}>
        <SelectTrigger id={id} data-testid={`select-${id}`}>
          <SelectValue placeholder={t('orgs.selectGenderReq')} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="male">{t('orgs.maleOption')}</SelectItem>
          <SelectItem value="female">{t('orgs.femaleOption')}</SelectItem>
        </SelectContent>
      </Select>
      {error && (
        <p className="text-xs text-destructive mt-1" data-testid={`error-${id}`}>{error}</p>
      )}
    </div>
  );
}

/** A student's licence as the roster shows it (migration 050). */
function licenceState(member: OrganizationMember): 'allocated' | 'none' | 'used' {
  if (member.licenceAllocatedAt) return 'allocated';
  return member.reportForCurrentGrade ? 'used' : 'none';
}

/** The JSON body of a failed apiRequest, when it carried one ("409: {...}"). */
function parseErrorBody(error: unknown): any {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const i = msg.indexOf('{');
  if (i < 0) return null;
  try { return JSON.parse(msg.slice(i)); } catch { return null; }
}

function CreateMemberForm({ organizationId, onSuccess }: { organizationId: string; onSuccess: () => void }) {
  const { toast } = useToast();
  const { t } = useTranslation('admin');
  const [formData, setFormData] = useState({
    fullName: "",
    grade: "",
    studentId: "",
    studentGender: "",
    dateOfBirth: "",
    username: "",
    passwordComplexity: "medium" as "easy" | "medium" | "strong",
    allocateLicence: true,
  });
  const [createdCredentials, setCreatedCredentials] = useState<{ username: string; password: string } | null>(null);
  // Grade and gender are required by the DB (the role-scoped CHECK on
  // organization_members) and by studentDemographicsSchema on the server. Both
  // controls are Radix Selects, not native inputs, so a `required` attribute
  // does nothing — the gate has to be explicit.
  //
  // dateOfBirth joins them in the gate but NOT for that reason: it is a native
  // date input, so `required` does work and the browser blocks an empty submit
  // on its own. It is gated here anyway so all three required fields fail the
  // same way — a browser bubble on one and an inline red sentence on the other
  // two is the kind of split that makes a form feel broken — and so the gate
  // survives the control being changed later.
  const [fieldErrors, setFieldErrors] = useState<{ grade?: string; studentGender?: string; dateOfBirth?: string }>({});

  const mutation = useMutation({
    mutationFn: async (data: typeof formData) => {
      const response = await apiRequest('POST', `/api/admin/organizations/${organizationId}/members`, data);
      return await response.json();
    },
    onSuccess: (data) => {
      setCreatedCredentials({ username: data.user.username, password: data.password });
      toast({
        title: t('superadmin.success'),
        description: formData.allocateLicence && data.licenceAllocated === false
          ? `${t('orgs.studentCreateSuccess')} ${t('orgs.addedUnallocated')}`
          : t('orgs.studentCreateSuccess'),
      });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', organizationId, 'members'] });
    },
    onError: (error: any) => {
      toast({ 
        title: t('superadmin.error'), 
        description: consentBlockedMessage(error, t) ?? serverErrorMessage(error) ?? t('orgs.studentCreateError'), 
        variant: "destructive" 
      });
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const errors: { grade?: string; studentGender?: string; dateOfBirth?: string } = {};
    if (!formData.grade) errors.grade = t('orgs.fieldRequired');
    if (!formData.studentGender) errors.studentGender = t('orgs.fieldRequired');
    if (!formData.dateOfBirth) errors.dateOfBirth = t('orgs.fieldRequired');
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    mutation.mutate(formData);
  };

  const handleDownloadCredentials = () => {
    if (!createdCredentials) return;
    
    const content = `${t('orgs.usernameFieldLabel')}: ${createdCredentials.username}\n${t('orgs.passwordFieldLabel')}: ${createdCredentials.password}`;
    const blob = new Blob([content], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${createdCredentials.username}-credentials.txt`;
    a.click();
    URL.revokeObjectURL(url);
    
    onSuccess();
  };

  if (createdCredentials) {
    return (
      <div className="space-y-6">
        <DialogHeader>
          <DialogTitle>{t('orgs.studentAccountCreated')}</DialogTitle>
          <DialogDescription>
            {t('orgs.studentAccountCreatedDesc')}
          </DialogDescription>
        </DialogHeader>

        <StickyNote color="yellow" rotation="1" className="mx-auto">
          <div className="space-y-3">
            <div>
              <p className="text-xs text-muted-foreground mb-1">{t('orgs.usernameFieldLabel')}</p>
              <p className="font-mono font-bold text-lg">{createdCredentials.username}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground mb-1">{t('orgs.passwordFieldLabel')}</p>
              <p className="font-mono font-bold text-lg">{createdCredentials.password}</p>
            </div>
          </div>
        </StickyNote>

        <div className="flex gap-2 justify-end">
          <Button variant="outline" onClick={() => {
            navigator.clipboard.writeText(`${t('orgs.usernameFieldLabel')}: ${createdCredentials.username}\n${t('orgs.passwordFieldLabel')}: ${createdCredentials.password}`);
            toast({ title: t('orgs.copiedTitle'), description: t('orgs.credentialsCopiedClipboard') });
          }}>
            {t('orgs.copyToClipboardBtn')}
          </Button>
          <Button onClick={handleDownloadCredentials} data-testid="button-download-credentials">
            <Download className="w-4 h-4 mr-2" />
            {t('orgs.downloadCloseBtn')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t('orgs.addStudentFormTitle')}</DialogTitle>
        <DialogDescription>
          {t('orgs.addStudentFormDesc')}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div>
          <Label htmlFor="full-name">{t('orgs.fullNameRequired')}</Label>
          <Input
            id="full-name"
            value={formData.fullName}
            onChange={(e) => setFormData(f => ({ ...f, fullName: e.target.value }))}
            required
            placeholder={t('orgs.fullNamePlaceholder')}
            data-testid="input-full-name"
          />
        </div>

        <div className="grid grid-cols-2 gap-4">
          <GradeSelect
            id="grade"
            value={formData.grade}
            onValueChange={(value) => {
              setFormData(f => ({ ...f, grade: value }));
              setFieldErrors(e => ({ ...e, grade: undefined }));
            }}
            error={fieldErrors.grade}
          />

          <div>
            <Label htmlFor="student-id">{t('orgs.studentIdFieldLabel')}</Label>
            <Input
              id="student-id"
              value={formData.studentId}
              onChange={(e) => setFormData(f => ({ ...f, studentId: e.target.value }))}
              placeholder={t('orgs.optionalPlaceholder')}
              data-testid="input-student-id"
            />
          </div>
        </div>

        <GenderSelect
          id="student-gender"
          value={formData.studentGender}
          onValueChange={(value) => {
            setFormData(f => ({ ...f, studentGender: value }));
            setFieldErrors(e => ({ ...e, studentGender: undefined }));
          }}
          error={fieldErrors.studentGender}
        />

        <DateOfBirthField
          id="date-of-birth"
          value={formData.dateOfBirth}
          onChange={(value) => {
            setFormData(f => ({ ...f, dateOfBirth: value }));
            setFieldErrors(err => ({ ...err, dateOfBirth: undefined }));
          }}
          error={fieldErrors.dateOfBirth}
        />

        <div>
          <Label htmlFor="username">{t('orgs.usernameOptField')}</Label>
          <Input
            id="username"
            value={formData.username}
            onChange={(e) => setFormData(f => ({ ...f, username: e.target.value }))}
            placeholder={t('orgs.autoGeneratedPlaceholder')}
            data-testid="input-username"
          />
          <p className="text-xs text-muted-foreground mt-1">
            {t('orgs.autoGeneratedHint')}
          </p>
        </div>

        <div>
          <Label htmlFor="password-complexity">{t('orgs.passwordComplexityLabel')}</Label>
          <Select 
            value={formData.passwordComplexity} 
            onValueChange={(value: "easy" | "medium" | "strong") => setFormData(f => ({ ...f, passwordComplexity: value }))}
          >
            <SelectTrigger id="password-complexity" data-testid="select-password-complexity">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="easy">{t('orgs.passwordEasy')}</SelectItem>
              <SelectItem value="medium">{t('orgs.passwordMedium')}</SelectItem>
              <SelectItem value="strong">{t('orgs.passwordStrong')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={formData.allocateLicence}
          onCheckedChange={(v) => setFormData(f => ({ ...f, allocateLicence: v === true }))}
          data-testid="checkbox-allocate-licence"
        />
        {t('orgs.allocateOne')}
      </label>

      <div className="flex justify-end gap-2 pt-4">
        <Button type="submit" disabled={mutation.isPending} data-testid="button-submit-member">
          {mutation.isPending ? t('orgs.creatingStudentBtn') : t('orgs.createStudentAccountBtn')}
        </Button>
      </div>
    </form>
  );
}

/**
 * The columns the bulk-upload CSV must carry, matched by name.
 *
 * These four are the ones studentDemographicsSchema rejects a create without
 * (shared/schema.ts), so a file missing any of them fails every row. Listing
 * them here lets the form say so once, before uploading, instead of the admin
 * reading five hundred copies of the same sentence.
 *
 * studentId and studentName stay optional; studentName falls back to fullName at
 * the sink. There is no studentAge column any more — it was superseded by
 * dateOfBirth and dropped in server/migrations/017_drop_student_age.sql.
 */
function BulkUploadForm({ organizationId, onSuccess }: { organizationId: string; onSuccess: () => void }) {
  const { toast } = useToast();
  const { t } = useTranslation('admin');
  const [file, setFile] = useState<File | null>(null);
  const [passwordComplexity, setPasswordComplexity] = useState<"easy" | "medium" | "strong">("medium");
  const [allocateLicences, setAllocateLicences] = useState(false);
  const [uploadResult, setUploadResult] = useState<{ success: number; failed: number; credentials: any[]; errors?: { member?: { fullName?: string }; error?: string }[]; allocation?: { ok: boolean; allocated?: number; free?: number; requested?: number } | null } | null>(null);

  const mutation = useMutation({
    mutationFn: async () => {
      if (!file) throw new Error("No file selected");
      
      const text = await file.text();
      const parsed = parseBulkStudentCsv(text);
      if (!parsed.ok) {
        // One clear failure before anything is sent, rather than N identical
        // per-row errors coming back from the sink. The parser reports column
        // NAMES; the sentence is this layer's to compose, in the admin's
        // language.
        throw new Error(t('orgs.csvMissingColumns', { columns: parsed.missingColumns.join(', ') }));
      }
      const students = parsed.rows;

      const response = await apiRequest('POST', `/api/admin/organizations/${organizationId}/members/bulk`, {
        members: students,
        passwordComplexity,
        allocateLicences,
      });
      return await response.json();
    },
    onSuccess: (data) => {
      setUploadResult(data);
      toast({ 
        title: t('orgs.uploadCompleteTitle'), 
        description: t('orgs.bulkUploadSuccess', { n: data.success }) 
      });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
    },
    onError: (error: any) => {
      toast({ 
        title: t('superadmin.error'), 
        description: consentBlockedMessage(error, t) ?? serverErrorMessage(error) ?? t('orgs.bulkUploadError'), 
        variant: "destructive" 
      });
    },
  });

  const handleDownloadTemplate = () => {
    // Regenerated for the named-column contract. The previous template was
    // stale in three ways at once, each of which would now produce a wrong
    // record or a rejected file: its first column was headed `username` but
    // held the student's NAME (and its sample values, "ahmed.ali", were
    // usernames — a child's name column seeded with a login); it carried no
    // dateOfBirth, which is now required; and it presented studentGender as
    // just another trailing column when the sink has required it since the
    // demographics guard landed.
    //
    // studentAge is gone from the template and from the schema
    // (server/migrations/017_drop_student_age.sql). dateOfBirth replaced it: a
    // school states a birth date once and the server derives the age at each
    // assessment, where an age typed into a spreadsheet is wrong within twelve
    // months. A column the parser now ignores has no business in a template
    // handed to schools.
    //
    // Names are quoted so the sample survives being edited into one containing
    // a comma, which is the first thing a real school will do.
    const csv =
      "fullName,grade,studentGender,dateOfBirth,studentId,studentName\n" +
      '"Ahmed Ali",grade10,male,2010-03-14,S12345,"Ahmed Ali"\n' +
      '"Fatima Hassan",grade11,female,2009-11-02,S12346,"Fatima Hassan"';
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'student-template.csv';
    a.click();
    URL.revokeObjectURL(url);
  };

  const handleDownloadCredentials = () => {
    if (!uploadResult) return;
    
    const csv = "username,password,grade,studentId\n" + 
      uploadResult.credentials.map(c => 
        `${c.username},${c.password},${c.grade || ''},${c.studentId || ''}`
      ).join('\n');
    
    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `student-credentials-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
    
    onSuccess();
  };

  if (uploadResult) {
    return (
      <div className="space-y-6">
        <DialogHeader>
          <DialogTitle>{t('orgs.uploadCompleteTitle')}</DialogTitle>
          <DialogDescription>
            {t('orgs.uploadCompleteDesc', { n: uploadResult.success })}
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-4">
          <StickyNote color="green" rotation="1">
            <p className="text-xs text-muted-foreground mb-1">{t('orgs.createdLabel')}</p>
            <p className="text-3xl font-bold">{uploadResult.success}</p>
          </StickyNote>
          <StickyNote color="pink" rotation="-1">
            <p className="text-xs text-muted-foreground mb-1">{t('orgs.failedLabel')}</p>
            <p className="text-3xl font-bold">{uploadResult.failed}</p>
          </StickyNote>
        </div>

        {uploadResult.allocation && (
          <p
            className={`text-sm rounded-md border p-3 ${uploadResult.allocation.ok ? '' : 'border-amber-500/40 bg-amber-500/10'}`}
            data-testid="text-bulk-allocation"
          >
            {uploadResult.allocation.ok
              ? t('orgs.licencesAllocatedToast', { count: uploadResult.allocation.allocated ?? 0 })
              : t('orgs.uploadAllocationFailed', { free: uploadResult.allocation.free ?? 0, requested: uploadResult.allocation.requested ?? 0 })}
          </p>
        )}

        {/* WHICH rows failed, and why. The server always sent this; the dialog
            showed only the count, so an admin with a 300-row file and
            "Failed 2" had no way to find the two. */}
        {(uploadResult.errors?.length ?? 0) > 0 && (
          <div className="rounded-md border border-destructive/40 p-3 space-y-2" data-testid="list-bulk-upload-errors">
            <p className="text-sm font-medium">{t('orgs.failedRowsTitle')}</p>
            <ul className="text-sm space-y-1 max-h-48 overflow-y-auto">
              {uploadResult.errors!.map((e, i) => (
                <li key={i} data-testid={`bulk-upload-error-${i}`}>
                  <span className="font-medium" dir="auto">{e.member?.fullName || t('orgs.failedRowUnnamed')}</span>
                  {' — '}
                  <span className="text-muted-foreground">{e.error}</span>
                </li>
              ))}
            </ul>
          </div>
        )}

        <div className="flex gap-2 justify-end">
          <Button onClick={handleDownloadCredentials} data-testid="button-download-all-credentials">
            <FileDown className="w-4 h-4 mr-2" />
            {t('orgs.downloadCredentialsCSV')}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <DialogHeader>
        <DialogTitle>{t('orgs.bulkUploadFormTitle')}</DialogTitle>
        <DialogDescription>
          {t('orgs.bulkUploadFormDesc')}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div className="bg-muted/50 p-4 rounded-lg space-y-3">
          <p className="text-sm font-medium">{t('orgs.csvFormatLabel')}</p>
          <p className="text-xs text-muted-foreground">
            {/* Read from BULK_REQUIRED_COLUMNS rather than restated, so the
                panel and the check that rejects the file cannot disagree about
                what is required. The previous copy said "Required: username,
                grade" and listed studentGender as optional, which had been
                untrue since the demographics guard landed. */}
            {t('orgs.csvRequiredCols')}<span className="font-semibold">{BULK_REQUIRED_COLUMNS.join(', ')}</span>
            <br />
            {t('orgs.csvOptionalCols')}<span className="font-semibold">studentId, studentName</span>
            <br />
            <span className="text-xs text-muted-foreground/70">{t('orgs.csvDateFormatNote')}</span>
            <br />
            <span className="text-xs text-muted-foreground/70">{t('orgs.csvColumnOrderNote')}</span>
          </p>
          <Button 
            variant="outline" 
            size="sm" 
            onClick={handleDownloadTemplate}
            data-testid="button-download-template"
          >
            <Download className="w-4 h-4 mr-2" />
            {t('orgs.downloadTemplateBtn')}
          </Button>
        </div>

        <div>
          <Label htmlFor="csv-file">{t('orgs.uploadCSVLabel')}</Label>
          <Input
            id="csv-file"
            type="file"
            accept=".csv"
            onChange={(e) => setFile(e.target.files?.[0] || null)}
            required
            data-testid="input-csv-file"
          />
        </div>

        <div>
          <Label htmlFor="bulk-password-complexity">{t('orgs.passwordComplexityLabel')}</Label>
          <Select 
            value={passwordComplexity} 
            onValueChange={(value: "easy" | "medium" | "strong") => setPasswordComplexity(value)}
          >
            <SelectTrigger id="bulk-password-complexity" data-testid="select-bulk-password-complexity">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="easy">{t('orgs.passwordEasy')}</SelectItem>
              <SelectItem value="medium">{t('orgs.passwordMedium')}</SelectItem>
              <SelectItem value="strong">{t('orgs.passwordStrong')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
      </div>

      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={allocateLicences}
          onCheckedChange={(v) => setAllocateLicences(v === true)}
          data-testid="checkbox-bulk-allocate"
        />
        {t('orgs.allocateOnUpload')}
      </label>

      <div className="flex justify-end gap-2 pt-4">
        <Button 
          onClick={() => mutation.mutate()} 
          disabled={!file || mutation.isPending}
          data-testid="button-submit-bulk-upload"
        >
          {mutation.isPending ? t('orgs.uploadingStudents') : t('orgs.uploadStudentsBtn')}
        </Button>
      </div>
    </div>
  );
}

/**
 * Edit an existing student's details.
 *
 * A separate component from CreateMemberForm rather than a mode of it, matching
 * CreateOrganizationForm / EditOrganizationForm in this file. Create owns the
 * credential hand-off (it returns a different subtree once the password exists),
 * offers username and passwordComplexity, and reads a user+password out of its
 * response. None of that has an edit equivalent: the PATCH route returns a bare
 * member row, and username in particular must never change — it is a credential
 * the student has already been given.
 *
 * Prefills the name from studentName, the value the school actually typed. The
 * fallback to the users columns is for the admin rows this form is not offered
 * for; it costs one expression and means the field is never blank if this is
 * ever reached another way.
 */
function EditMemberForm({ member, organizationId, onSuccess }: {
  member: OrganizationMember;
  organizationId: string;
  onSuccess: () => void;
}) {
  const { toast } = useToast();
  const { t } = useTranslation('admin');
  const [formData, setFormData] = useState({
    fullName: memberDisplayName(member),
    grade: member.grade || "",
    studentGender: member.studentGender || "",
    studentId: member.studentId || "",
    // Prefilled from the member row, which is why the projection had to return
    // it. Falls back to "" for the student rows that predate the column — they
    // have no DOB and none is derivable, so the admin is asked for one the first
    // time they open this form. That is the fill-in path migration 015 leaves
    // open, and it is why the role-scoped CHECK cannot land yet.
    dateOfBirth: member.dateOfBirth || "",
  });
  // Same gate as CreateMemberForm, for the same reason: grade and gender are
  // Radix Selects, not native inputs, so a `required` attribute does nothing.
  // The server rejects a cleared value on either (admin.routes.ts), but the
  // admin should not have to submit to find that out.
  //
  // dateOfBirth is gated too, though `required` does work on it, so all three
  // fail the same way rather than one raising a browser bubble and two an
  // inline sentence. It matters more here than on the create form: an existing
  // student row can legitimately arrive with no DOB, so this field starts EMPTY
  // on exactly the rows an admin opens in order to fix them.
  const [fieldErrors, setFieldErrors] = useState<{ grade?: string; studentGender?: string; dateOfBirth?: string }>({});

  const mutation = useMutation({
    mutationFn: async (data: typeof formData) => {
      // studentId is the one clearable field — "" reaches the server as a clear
      // and is stored as null, which is why it is sent as-is rather than omitted.
      return apiRequest('PATCH', `/api/admin/organizations/${organizationId}/members/${member.id}`, data);
    },
    onSuccess: () => {
      toast({ title: t('superadmin.success'), description: t('orgs.studentUpdateSuccess') });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', organizationId, 'members'] });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
      onSuccess();
    },
    onError: (error: unknown) => {
      toast({
        title: t('superadmin.error'),
        description: serverErrorMessage(error) || t('orgs.studentUpdateError'),
        variant: "destructive",
      });
    },
  });

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const errors: { grade?: string; studentGender?: string; dateOfBirth?: string } = {};
    if (!formData.grade) errors.grade = t('orgs.fieldRequired');
    if (!formData.studentGender) errors.studentGender = t('orgs.fieldRequired');
    if (!formData.dateOfBirth) errors.dateOfBirth = t('orgs.fieldRequired');
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) return;
    mutation.mutate(formData);
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-4">
      <DialogHeader>
        <DialogTitle>{t('orgs.editStudentTitle')}</DialogTitle>
        <DialogDescription>
          {t('orgs.editStudentDesc', { username: member.user.username })}
        </DialogDescription>
      </DialogHeader>

      <div className="space-y-4">
        <div>
          <Label htmlFor="edit-full-name">{t('orgs.fullNameRequired')}</Label>
          <Input
            id="edit-full-name"
            value={formData.fullName}
            onChange={(e) => setFormData(f => ({ ...f, fullName: e.target.value }))}
            required
            placeholder={t('orgs.fullNamePlaceholder')}
            data-testid="input-edit-full-name"
          />
          <p className="text-xs text-muted-foreground mt-1">
            {t('orgs.editStudentUsernameHint')}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-4">
          <GradeSelect
            id="edit-grade"
            value={formData.grade}
            onValueChange={(value) => {
              setFormData(f => ({ ...f, grade: value }));
              setFieldErrors(e => ({ ...e, grade: undefined }));
            }}
            error={fieldErrors.grade}
          />

          <div>
            <Label htmlFor="edit-student-id">{t('orgs.studentIdFieldLabel')}</Label>
            <Input
              id="edit-student-id"
              value={formData.studentId}
              onChange={(e) => setFormData(f => ({ ...f, studentId: e.target.value }))}
              placeholder={t('orgs.optionalPlaceholder')}
              data-testid="input-edit-student-id"
            />
          </div>
        </div>

        <GenderSelect
          id="edit-student-gender"
          value={formData.studentGender}
          onValueChange={(value) => {
            setFormData(f => ({ ...f, studentGender: value }));
            setFieldErrors(e => ({ ...e, studentGender: undefined }));
          }}
          error={fieldErrors.studentGender}
        />

        <DateOfBirthField
          id="edit-date-of-birth"
          value={formData.dateOfBirth}
          onChange={(value) => {
            setFormData(f => ({ ...f, dateOfBirth: value }));
            setFieldErrors(e => ({ ...e, dateOfBirth: undefined }));
          }}
          error={fieldErrors.dateOfBirth}
        />
      </div>

      <div className="flex justify-end gap-2 pt-4">
        <Button type="submit" disabled={mutation.isPending} data-testid="button-submit-edit-student">
          {mutation.isPending ? t('orgs.updatingStudent') : t('orgs.updateStudentBtn')}
        </Button>
      </div>
    </form>
  );
}

function MemberActions({ member, organizationId, unlimited = false }: { member: OrganizationMember; organizationId: string; unlimited?: boolean }) {
  const { toast } = useToast();
  const { t } = useTranslation('admin');
  const [isResetDialogOpen, setIsResetDialogOpen] = useState(false);
  const [isEditDialogOpen, setIsEditDialogOpen] = useState(false);
  const [newPassword, setNewPassword] = useState<string | null>(null);

  const deleteMutation = useMutation({
    mutationFn: async (disposition: 'erase' | 'detach') => {
      return apiRequest('DELETE', `/api/admin/organizations/${organizationId}/members/${member.id}`, { disposition });
    },
    onSuccess: () => {
      toast({ title: t('superadmin.success'), description: t('orgs.studentDeletedSuccess') });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', organizationId, 'members'] });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
    },
    onError: (error: any) => {
      toast({ 
        title: t('superadmin.error'), 
        description: serverErrorMessage(error) || t('orgs.studentDeletedError'), 
        variant: "destructive" 
      });
    },
  });

  // Allow, or withdraw, ONE repeat of the grade this student already has a
  // report for. The repeat spends another of the school's licences.
  const repeatMutation = useMutation({
    mutationFn: async (allowed: boolean) => {
      const res = await apiRequest('POST', `/api/admin/organizations/${organizationId}/members/${member.id}/repeat`, { allowed });
      return await res.json();
    },
    onSuccess: (data: { repeatAllowed: boolean }) => {
      toast({
        title: t('superadmin.success'),
        description: t(data.repeatAllowed ? 'orgs.repeatAllowedToast' : 'orgs.repeatWithdrawnToast', { name: memberDisplayName(member) }),
      });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', organizationId, 'members'] });
    },
    onError: (error: any) => {
      toast({ title: t('superadmin.error'), description: serverErrorMessage(error) || t('orgs.repeatError'), variant: "destructive" });
    },
  });

  const oneLicenceMutation = useMutation({
    mutationFn: async (action: 'allocate' | 'revoke') => {
      const res = await apiRequest('POST', `/api/admin/organizations/${organizationId}/members/licences`, { memberIds: [member.id], action });
      return { action, body: await res.json() };
    },
    onSuccess: ({ action, body }) => {
      const n = action === 'allocate' ? body.allocated : body.revoked;
      const skippedReport = (body.skipped ?? []).filter((x: { reason: string }) => x.reason === 'has_report_for_grade').length;
      toast({
        title: (n ?? 0) > 0
          ? t('superadmin.success')
          : t(action === 'allocate' ? 'orgs.nothingAllocatedTitle' : 'orgs.nothingRevokedTitle'),
        description: action === 'allocate'
          ? [t('orgs.licencesAllocatedToast', { count: n }), skippedReport ? t('orgs.licencesSkippedReport', { count: skippedReport }) : ''].filter(Boolean).join(' ')
          : t('orgs.licencesRevokedToast', { count: n }),
      });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations', organizationId, 'members'] });
      queryClient.invalidateQueries({ queryKey: ['/api/admin/organizations'] });
    },
    onError: (error: any) => {
      const body = parseErrorBody(error);
      toast({
        title: t('superadmin.error'),
        description: body?.code === 'NOT_ENOUGH_LICENCES'
          ? t('orgs.notEnoughLicences', { free: body.free, requested: body.requested })
          : serverErrorMessage(error) || t('orgs.licencesError'),
        variant: "destructive",
      });
    },
  });

  const resetPasswordMutation = useMutation({
    mutationFn: async (passwordComplexity: "easy" | "medium" | "strong") => {
      const response = await apiRequest(
        'POST', 
        `/api/admin/organizations/${organizationId}/members/${member.id}/reset-password`,
        { passwordComplexity }
      );
      return await response.json();
    },
    onSuccess: (data) => {
      setNewPassword(data.password);
      toast({ title: t('superadmin.success'), description: t('orgs.passwordResetSuccess') });
    },
    onError: (error: unknown) => {
      toast({ title: t('superadmin.error'), description: serverErrorMessage(error) || t('orgs.passwordResetError'), variant: "destructive" });
    },
  });

  if (newPassword) {
    return (
      <Dialog open={true} onOpenChange={() => setNewPassword(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('orgs.newPasswordTitle')}</DialogTitle>
            <DialogDescription>
              {t('orgs.studentAccountCreatedDesc')}
            </DialogDescription>
          </DialogHeader>

          <div className="rounded-lg border bg-muted/40 p-4 space-y-3">
            <div>
              <p className="text-xs text-muted-foreground mb-1">{t('orgs.usernameFieldLabel')}</p>
              <p className="font-mono font-semibold">{member.user.username}</p>
            </div>
            <div>
              <p className="text-xs text-muted-foreground mb-1">{t('orgs.newPasswordLabel')}</p>
              <p className="font-mono font-bold text-lg">{newPassword}</p>
            </div>
          </div>

          <div className="flex gap-2 justify-end">
            <Button variant="outline" onClick={() => {
              navigator.clipboard.writeText(`${t('orgs.usernameFieldLabel')}: ${member.user.username}\n${t('orgs.passwordFieldLabel')}: ${newPassword}`);
              toast({ title: t('orgs.copiedTitle'), description: t('orgs.credentialsCopiedClipboard') });
            }}>
              {t('orgs.copyToClipboardBtn')}
            </Button>
            <Button onClick={() => setNewPassword(null)}>
              {t('orgs.closeBtn')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    );
  }

  return (
    <div className="flex gap-1 justify-end">
      {/* Open this student's report. Offered only when one exists; the server
          decides whether THIS viewer may read it (staffReportAccess.ts), so the
          button is a convenience and never the control. */}
      {member.role === 'student' && member.hasCompletedAssessment && (
        <Button
          variant="ghost"
          size="icon"
          asChild
          title={t('orgs.viewResults')}
          aria-label={t('orgs.viewResults')}
          data-testid={`button-view-report-${member.id}`}
        >
          <a href={`/api/staff/students/${member.userId}/report`} target="_blank" rel="noopener noreferrer">
            <Eye className="w-4 h-4" />
          </a>
        </Button>
      )}
      {/* Only for a student who HAS a report: with none there is nothing to
          repeat. Filled when a repeat is currently allowed, so the state is
          visible on the row and one more press withdraws it. */}
      {/* ALLOCATE / REVOKE THIS STUDENT'S LICENCE (owner, 2026-12-08). Not
          for a student whose licence would be a repeat: that is the repeat
          button beside it, which allocates as it allows. */}
      {member.role === 'student' && !unlimited && (member.licenceAllocatedAt || !member.reportForCurrentGrade) && (
        <Button
          variant={member.licenceAllocatedAt ? "secondary" : "ghost"}
          size="icon"
          title={t(member.licenceAllocatedAt ? 'orgs.revokeOne' : 'orgs.allocateOne')}
          aria-label={t(member.licenceAllocatedAt ? 'orgs.revokeOne' : 'orgs.allocateOne')}
          aria-pressed={!!member.licenceAllocatedAt}
          disabled={oneLicenceMutation.isPending}
          onClick={() => oneLicenceMutation.mutate(member.licenceAllocatedAt ? 'revoke' : 'allocate')}
          data-testid={`button-licence-${member.id}`}
        >
          <Ticket className="w-4 h-4" />
        </Button>
      )}
      {member.role === 'student' && member.hasCompletedAssessment && (
        <Button
          variant={member.repeatAllowed ? "secondary" : "ghost"}
          size="icon"
          title={t(member.repeatAllowed ? 'orgs.repeatWithdraw' : 'orgs.repeatAllow')}
          aria-label={t(member.repeatAllowed ? 'orgs.repeatWithdraw' : 'orgs.repeatAllow')}
          aria-pressed={!!member.repeatAllowed}
          disabled={repeatMutation.isPending}
          onClick={() => repeatMutation.mutate(!member.repeatAllowed)}
          data-testid={`button-repeat-${member.id}`}
        >
          <RotateCcw className="w-4 h-4" />
        </Button>
      )}
      {/* Students only. An admin member row has no name, gender or grade — the
          CHECK exempts it and no admin-creating path collects them — so this
          form would ask an admin to invent demographics for themselves, and the
          server would then require them. Renaming a school admin is a different
          job on a different row (users), not this one. */}
      {member.role === 'student' && (
        <Dialog open={isEditDialogOpen} onOpenChange={setIsEditDialogOpen}>
          <DialogTrigger asChild>
            <Button variant="ghost" size="icon" title={t('orgs.editStudentTitle')} aria-label={t('orgs.editStudentTitle')} data-testid={`button-edit-member-${member.id}`}>
              <Edit className="w-4 h-4" />
            </Button>
          </DialogTrigger>
          <DialogContent>
            <EditMemberForm
              member={member}
              organizationId={organizationId}
              onSuccess={() => setIsEditDialogOpen(false)}
            />
          </DialogContent>
        </Dialog>
      )}

      <Dialog open={isResetDialogOpen} onOpenChange={setIsResetDialogOpen}>
        <DialogTrigger asChild>
          <Button variant="ghost" size="icon" title={t('orgs.resetPassword')} aria-label={t('orgs.resetPassword')} data-testid={`button-reset-password-${member.id}`}>
            <Key className="w-4 h-4" />
          </Button>
        </DialogTrigger>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('orgs.resetPasswordTitle')}</DialogTitle>
            <DialogDescription>
              {t('orgs.resetPasswordDesc', { name: memberDisplayName(member) })}
            </DialogDescription>
          </DialogHeader>
          
          <div className="space-y-4">
            <Button 
              variant="outline" 
              className="w-full justify-start" 
              onClick={() => {
                resetPasswordMutation.mutate("easy");
                setIsResetDialogOpen(false);
              }}
            >
              {t('orgs.passwordEasy')}
            </Button>
            <Button 
              variant="outline" 
              className="w-full justify-start" 
              onClick={() => {
                resetPasswordMutation.mutate("medium");
                setIsResetDialogOpen(false);
              }}
            >
              {t('orgs.passwordMedium')}
            </Button>
            <Button 
              variant="outline" 
              className="w-full justify-start" 
              onClick={() => {
                resetPasswordMutation.mutate("strong");
                setIsResetDialogOpen(false);
              }}
            >
              {t('orgs.passwordStrong')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {member.role !== 'admin' && (
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button 
              variant="ghost" 
              size="icon"
              title={t('orgs.deleteStudentTitle')}
              aria-label={t('orgs.deleteStudentTitle')}
              data-testid={`button-delete-member-${member.id}`}
            >
              <Trash2 className="w-4 h-4 text-destructive" />
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>{t('orgs.deleteStudentTitle')}</AlertDialogTitle>
              <AlertDialogDescription>
                {t('orgs.deleteStudentDesc', { name: memberDisplayName(member) })}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {/* WHICH OPTION IS RECOMMENDED IS DECIDED BY WHETHER A REPORT EXISTS,
                mirroring recommendedDisposition() on the server. It is shown and
                emphasised, never applied silently: the endpoint has no default and
                400s without an explicit disposition, because a default is a
                decision nobody saw. */}
            <div className="rounded-lg border bg-muted/40 p-3 text-sm">
              {member.hasCompletedAssessment
                ? t('orgs.removalHasReport')
                : t('orgs.removalNoReport')}
            </div>
            {/* flex-col — see the bulk dialog's footer. The base flex-col-reverse
                stacked the destructive action first below 640px. */}
            <AlertDialogFooter className="flex-col sm:flex-wrap">
              <AlertDialogCancel>{t('orgs.cancel')}</AlertDialogCancel>
              <AlertDialogAction
                onClick={() => deleteMutation.mutate('detach')}
                className={member.hasCompletedAssessment ? undefined : "bg-muted text-muted-foreground hover:bg-muted/80"}
                data-testid={`button-confirm-detach-${member.id}`}
              >
                {t('orgs.removalDetachBtn')}
              </AlertDialogAction>
              <AlertDialogAction 
                onClick={() => deleteMutation.mutate('erase')}
                className={member.hasCompletedAssessment
                  ? "bg-muted text-muted-foreground hover:bg-muted/80"
                  : "bg-destructive hover:bg-destructive/90"}
                data-testid={`button-confirm-delete-${member.id}`}
              >
                {t('orgs.removalEraseBtn')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      )}
    </div>
  );
}
