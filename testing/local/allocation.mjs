/**
 * A SCHOOL ALLOCATES A LICENCE TO A STUDENT BEFORE IT IS USED (owner,
 * 2026-12-08, migration 050).
 *
 * Until now a school's licences were one pool, checked when an assessment
 * started and spent when its report was made, so students starting together
 * near the end of a balance could get more reports than the school had
 * licences (races.mjs R-04). Now: allocated to a student, used by their report,
 * never more allocated than are free. Judged by the stored allocation and the
 * ledger, never by status alone.
 *
 *   AL-01  a student with no licence allocated cannot start (403), rows unchanged
 *   AL-02  allocated, the same student can start (control for AL-01)
 *   AL-03  THE CASE THAT MATTERS: 1 free, allocate to 2 -> 409, NOTHING allocated
 *   AL-04  1 free, allocate to 1 -> allocated; a second -> 409
 *   AL-05  revoked mid-assessment: the report is refused, nothing charged,
 *          the assessment stays unfinished (answers kept)
 *   AL-06  re-allocated: the report is made, charged once, the allocation cleared
 *   AL-07  a revoked student with an unfinished assessment may start over
 *   AL-08  another school's admin cannot allocate to this school's students
 *   AL-09  ...nor reach them through its OWN school's id (skipped, nothing set)
 *   AL-10  a student cannot call the route
 *   AL-11  bulk allocation skips a student with a report for their grade
 *   AL-12  allowing a repeat with none free -> 409; with one free it allocates;
 *          withdrawing gives it back
 *   AL-13  adding a student with none free -> added, unallocated (was a 400)
 *   AL-14  bulk upload asking for licences with too few free -> all added, none allocated
 *   AL-15  control: an unlimited school's student starts with no allocation
 */
import { build, Session } from "./fixtures.mjs";

const BASE = process.env.BASE ?? "http://127.0.0.1:5050";
async function sql(text, params = []) {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: `postgres://postgres:postgres@127.0.0.1:${process.env.PGLITE_TCP_PORT ?? 55432}/postgres` });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
const pause = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const results = [];
const rec = (id, what, pass, note = "") => {
  results.push({ id, pass });
  console.log(`${pass ? "PASS " : "FAIL "} ${id.padEnd(6)} ${what.padEnd(64)} ${note}`);
};

const { orgs } = await build();
const A = orgs.A, B = orgs.B;
const adminA = new Session("adminA"); await adminA.login(A.adminUsername, A.adminPassword); await adminA.get("/api/auth/user");
const adminB = new Session("adminB"); await adminB.login(B.adminUsername, B.adminPassword); await adminB.get("/api/auth/user");
const licences = (s, orgId, memberIds, action) => s.post(`/api/admin/organizations/${orgId}/members/licences`, { memberIds, action });
const allocatedAt = async (memberId) => { const r = await sql(`SELECT licence_allocated_at AS at FROM organization_members WHERE id = $1`, [memberId]); await pause(); return r[0]?.at ?? null; };
const rowsFor = async (userId) => { const r = await sql(`SELECT COUNT(*)::int AS n FROM assessments WHERE user_id = $1`, [userId]); await pause(); return r[0].n; };
// Leave the school exactly `n` free to allocate.
async function leaveFree(orgId, n) {
  await sql(`UPDATE organizations o SET total_licenses =
      (SELECT COUNT(*) FROM license_consumptions c WHERE c.organization_id = o.id AND c.currency = 'paid')
    + (SELECT COUNT(*) FROM organization_members m WHERE m.organization_id = o.id AND m.role = 'student' AND m.licence_allocated_at IS NOT NULL)
    + $2, reward_credits = 0 WHERE o.id = $1`, [orgId, n]);
  await pause();
}
async function addStudent(session, orgId, name, extra = {}) {
  const r = await session.post(`/api/admin/organizations/${orgId}/members`, {
    fullName: name, studentName: name, grade: "10", dateOfBirth: "2010-03-03", studentGender: "male", passwordComplexity: "medium", ...extra,
  });
  return { status: r.status, username: r.body?.user?.username, password: r.body?.password, userId: r.body?.user?.id, memberId: r.body?.member?.id, licenceAllocated: r.body?.licenceAllocated };
}
const riasec = () => { const r = {}; for (const t of ["R","I","A","S","E","C"]) for (let i = 1; i <= 5; i++) r[`${t}${i}`] = ((i + t.charCodeAt(0)) % 5) + 1; return r; };
const cvq = async () => { const items = (await (await fetch(`${BASE}/api/cvq/items`)).json()).items ?? []; const o = {}; items.forEach((it, i) => { o[it.id] = (i % 5) + 1; }); return o; };
const createBody = async () => ({ favoriteSubjects: ["Mathematics","Science","English"], interests: ["Technology","Healthcare","Business"],
  countryId: "uae", curriculum: "MOE National", grade: "10", riasecResponses: riasec(), cvqResponses: await cvq(), currentStep: 4 });
async function answerAll(s, id) {
  const gen = await s.post(`/api/assessments/${id}/quiz/generate`, {});
  await s.post(`/api/assessments/${id}/quiz/submit`, { responses: (gen.body?.questions ?? []).map((q) => ({ questionId: q.id, answer: typeof q.options?.[0] === "string" ? q.options[0] : q.options?.[0]?.text })) });
  await s.patch(`/api/assessments/${id}`, { interests: ["Technology","Healthcare","Business"], careerAspirations: ["Doctor"], visionAlignment: { healthcare: 5 }, currentStep: 6 });
  await s.post("/api/cvq/submit", { assessmentId: id, responses: await cvq(), durationSeconds: 120 });
}

// --------------------------------------------------------------- AL-01 / AL-02
const n1 = await addStudent(adminA, A.orgId, "Noor Unallocated");
const s1 = new Session("n1"); await s1.login(n1.username, n1.password);
{
  const before = await rowsFor(n1.userId);
  const r = await s1.post("/api/assessments", await createBody());
  const after = await rowsFor(n1.userId);
  rec("AL-01", "no licence allocated: cannot start", r.status === 403 && r.body?.code === "NO_LICENCE_ALLOCATED" && after === before,
    `HTTP ${r.status} ${r.body?.code} rows ${before}->${after}`);
  const a = await licences(adminA, A.orgId, [n1.memberId], "allocate");
  const r2 = await s1.post("/api/assessments", await createBody());
  rec("AL-02", "control: allocated, the same student can start", a.status === 200 && r2.status === 200 && !!(await allocatedAt(n1.memberId)),
    `allocate=${a.status} create=${r2.status}`);
  n1.assessmentId = r2.body?.id;
}

// --------------------------------------------------------------- AL-03 / AL-04
const n2 = await addStudent(adminA, A.orgId, "Sara Two");
const n3 = await addStudent(adminA, A.orgId, "Huda Three");
await leaveFree(A.orgId, 1);
{
  const r = await licences(adminA, A.orgId, [n2.memberId, n3.memberId], "allocate");
  const a2 = await allocatedAt(n2.memberId), a3 = await allocatedAt(n3.memberId);
  rec("AL-03", "1 free, 2 asked: refused, nobody allocated", r.status === 409 && r.body?.code === "NOT_ENOUGH_LICENCES" && r.body?.free === 1 && r.body?.requested === 2 && !a2 && !a3,
    `HTTP ${r.status} free=${r.body?.free} requested=${r.body?.requested} allocated=${!!a2},${!!a3}`);
  const ok = await licences(adminA, A.orgId, [n2.memberId], "allocate");
  const next = await licences(adminA, A.orgId, [n3.memberId], "allocate");
  rec("AL-04", "1 free: one allocated, the next refused", ok.status === 200 && !!(await allocatedAt(n2.memberId)) && next.status === 409 && !(await allocatedAt(n3.memberId)),
    `first=${ok.status} second=${next.status}`);
}

// --------------------------------------------------------------- AL-05 / AL-06 / AL-07
{
  await answerAll(s1, n1.assessmentId);
  await licences(adminA, A.orgId, [n1.memberId], "revoke");
  const ledgerBefore = (await sql(`SELECT COUNT(*)::int n FROM license_consumptions WHERE organization_id = $1`, [A.orgId]))[0].n; await pause();
  const g = await s1.post(`/api/recommendations/generate/${n1.assessmentId}`, {});
  const ledgerAfter = (await sql(`SELECT COUNT(*)::int n FROM license_consumptions WHERE organization_id = $1`, [A.orgId]))[0].n; await pause();
  const [row] = await sql(`SELECT is_completed FROM assessments WHERE id = $1`, [n1.assessmentId]); await pause();
  rec("AL-05", "revoked mid-way: report refused, nothing charged, answers kept",
    g.status === 403 && g.body?.code === "NO_LICENCE_ALLOCATED" && ledgerAfter === ledgerBefore && row?.is_completed === false,
    `HTTP ${g.status} ${g.body?.code} ledger ${ledgerBefore}->${ledgerAfter} completed=${row?.is_completed}`);

  const fresh = await s1.post("/api/assessments", await createBody());
  rec("AL-07", "revoked, with an unfinished assessment: may start over", fresh.status === 200, `HTTP ${fresh.status} ${fresh.body?.code ?? ""}`);

  await leaveFree(A.orgId, 1);
  await licences(adminA, A.orgId, [n1.memberId], "allocate");
  const g2 = await s1.post(`/api/recommendations/generate/${n1.assessmentId}`, {});
  const g3 = await s1.post(`/api/recommendations/generate/${n1.assessmentId}`, {});
  const ledger2 = (await sql(`SELECT COUNT(*)::int n FROM license_consumptions WHERE assessment_id = $1`, [n1.assessmentId]))[0].n; await pause();
  const held = await allocatedAt(n1.memberId);
  rec("AL-06", "re-allocated: report made, charged once, allocation used up",
    g2.status === 200 && g3.status === 200 && ledger2 === 1 && !held, `gen=${g2.status} regen=${g3.status} ledger=${ledger2} stillHeld=${!!held}`);
}

// --------------------------------------------------------------- AL-08 / AL-09 / AL-10
{
  const r = await licences(adminB, A.orgId, [n3.memberId], "allocate");
  rec("AL-08", "another school's admin cannot allocate here", r.status === 403 && !(await allocatedAt(n3.memberId)), `HTTP ${r.status}`);
  await leaveFree(B.orgId, 5);
  const r2 = await licences(adminB, B.orgId, [n3.memberId], "allocate");
  rec("AL-09", "...nor through its own school's id", r2.status === 200 && r2.body?.allocated === 0 && !(await allocatedAt(n3.memberId)),
    `HTTP ${r2.status} allocated=${r2.body?.allocated} skipped=${JSON.stringify(r2.body?.skipped)}`);
  const st = new Session("student-call"); await st.login(n2.username, n2.password); await st.get("/api/auth/user");
  const r3 = await licences(st, A.orgId, [n3.memberId], "allocate");
  rec("AL-10", "a student cannot call the route", r3.status === 403 && !(await allocatedAt(n3.memberId)), `HTTP ${r3.status}`);
}

// --------------------------------------------------------------- AL-11
{
  await leaveFree(A.orgId, 5);
  const r = await licences(adminA, A.orgId, [n1.memberId, n3.memberId], "allocate");
  const skipped = (r.body?.skipped ?? []).find((x) => x.memberId === n1.memberId)?.reason;
  rec("AL-11", "bulk allocation skips a student with a report for the grade",
    r.status === 200 && skipped === "has_report_for_grade" && !(await allocatedAt(n1.memberId)) && !!(await allocatedAt(n3.memberId)),
    `HTTP ${r.status} n1=${skipped} allocated=${r.body?.allocated}`);
}

// --------------------------------------------------------------- AL-12
{
  await leaveFree(A.orgId, 0);
  const url = `/api/admin/organizations/${A.orgId}/members/${n1.memberId}/repeat`;
  const none = await adminA.post(url, { allowed: true });
  const [r0] = await sql(`SELECT repeat_allowed, licence_allocated_at AS at FROM organization_members WHERE id = $1`, [n1.memberId]); await pause();
  await leaveFree(A.orgId, 1);
  const one = await adminA.post(url, { allowed: true });
  const [r1] = await sql(`SELECT repeat_allowed, licence_allocated_at AS at FROM organization_members WHERE id = $1`, [n1.memberId]); await pause();
  const off = await adminA.post(url, { allowed: false });
  const [r2] = await sql(`SELECT repeat_allowed, licence_allocated_at AS at FROM organization_members WHERE id = $1`, [n1.memberId]); await pause();
  rec("AL-12", "allow repeat: none free 409; one free allocates; withdraw returns it",
    none.status === 409 && !r0.repeat_allowed && !r0.at && one.status === 200 && r1.repeat_allowed && !!r1.at && off.status === 200 && !r2.repeat_allowed && !r2.at,
    `none=${none.status} one=${one.status}/${!!r1.at} off=${off.status}/${!!r2.at}`);
}

// --------------------------------------------------------------- AL-13 / AL-14
{
  await leaveFree(A.orgId, 0);
  const n4 = await addStudent(adminA, A.orgId, "Mariam Four", { allocateLicence: true });
  rec("AL-13", "none free: the student is added, unallocated", n4.status === 201 && n4.licenceAllocated === false && !(await allocatedAt(n4.memberId)),
    `HTTP ${n4.status} allocated=${n4.licenceAllocated}`);
  await leaveFree(A.orgId, 1);
  const bulk = await adminA.post(`/api/admin/organizations/${A.orgId}/members/bulk`, {
    passwordComplexity: "medium", allocateLicences: true,
    members: [
      { fullName: "Bulk One", grade: "10", dateOfBirth: "2010-01-01", studentGender: "male" },
      { fullName: "Bulk Two", grade: "10", dateOfBirth: "2010-01-02", studentGender: "female" },
    ],
  });
  const [cnt] = await sql(`SELECT COUNT(*) FILTER (WHERE licence_allocated_at IS NOT NULL)::int AS a, COUNT(*)::int AS n
                             FROM organization_members m JOIN users u ON u.id = m.user_id
                            WHERE m.organization_id = $1 AND u.first_name = 'Bulk'`, [A.orgId]); await pause();
  rec("AL-14", "bulk upload, too few free: all added, none allocated",
    bulk.status === 200 && bulk.body?.success === 2 && bulk.body?.allocation?.ok === false && cnt.n === 2 && cnt.a === 0,
    `HTTP ${bulk.status} added=${bulk.body?.success} allocation=${JSON.stringify(bulk.body?.allocation)} rows=${cnt.n}/${cnt.a}`);
}

// --------------------------------------------------------------- AL-15
{
  await sql(`UPDATE organizations SET is_unlimited_licenses = true WHERE id = $1`, [B.orgId]); await pause();
  const n5 = await addStudent(adminB, B.orgId, "Unlimited Student");
  const s5 = new Session("n5"); await s5.login(n5.username, n5.password);
  const r = await s5.post("/api/assessments", await createBody());
  rec("AL-15", "control: an unlimited school's student needs no allocation", r.status === 200, `HTTP ${r.status} ${r.body?.code ?? ""}`);
  await sql(`UPDATE organizations SET is_unlimited_licenses = false WHERE id = $1`, [B.orgId]); await pause();
}

const failed = results.filter((r) => !r.pass).length;
console.log(`\nallocation: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
