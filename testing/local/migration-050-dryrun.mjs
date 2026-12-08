/**
 * MIGRATION 050 — EXECUTED, NOT READ. Runs the file's DOWN, then its UP, on a
 * database holding students in each state the backfill must tell apart.
 *
 *   M-01  THE CASE THAT MATTERS: a student with an assessment in progress is
 *         given a licence, so the deploy does not strand them mid-assessment
 *   M-02  CONTROL: a student with nothing in progress is NOT given one
 *   M-03  never more than the school has free: one free, two wanting -> the
 *         most recently active gets it, the other does not
 *   M-04  a second run changes nothing
 *   M-05  the app reads the column afterwards (roster 200, field present)
 */
import { readFileSync } from "fs";
import { build, Session } from "./fixtures.mjs";

const results = [];
const rec = (id, what, pass, note = "") => {
  results.push({ id, pass });
  console.log(`${pass ? "PASS " : "FAIL "} ${id.padEnd(5)} ${what.padEnd(64)} ${note}`);
};
async function sql(text, params = []) {
  const { Client } = await import("pg");
  const c = new Client({ connectionString: `postgres://postgres:postgres@127.0.0.1:${process.env.PGLITE_TCP_PORT ?? 55432}/postgres` });
  await c.connect();
  try { return (await c.query(text, params)).rows; } finally { await c.end(); }
}
const pause = (ms = 500) => new Promise((r) => setTimeout(r, ms));
const raw = readFileSync("server/migrations/050_licence_allocation.sql", "utf8");
const upSql = raw.slice(0, raw.indexOf("-- DOWN"));
const downSql = raw.slice(raw.indexOf("-- DOWN")).split("\n").filter((l) => l.startsWith("-- ALTER")).map((l) => l.slice(3)).join("\n");

const { orgs } = await build();
const A = orgs.A, B = orgs.B;
const BASE = process.env.BASE ?? "http://127.0.0.1:5050";
const body = { favoriteSubjects: ["Mathematics","Science","English"], interests: ["Technology"], countryId: "uae", curriculum: "MOE National", grade: "10", currentStep: 4 };

// A1 and B2 each start an assessment while the fixture's allocations exist.
for (const st of [A.students[0], B.students[1]]) {
  const s = new Session(st.username); await s.login(st.username, st.password);
  const r = await s.post("/api/assessments", body);
  if (r.status !== 200) throw new Error(`fixture: create for ${st.username} answered ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  await pause();
}

// DOWN, then put the schools in the states the backfill must judge.
if (!downSql.trim()) throw new Error("no DOWN statement found in the file");
await sql(downSql); await pause();
await sql(`UPDATE organizations SET total_licenses = 1, reward_credits = 0 WHERE id = $1`, [B.orgId]); await pause();
// B1: a repeat permission and no assessment, inactive for a week.
await sql(`UPDATE organization_members SET repeat_allowed = true, updated_at = NOW() - INTERVAL '7 days' WHERE id = $1`, [B.students[0].memberId]); await pause();
await sql(`UPDATE assessments SET updated_at = NOW() WHERE user_id = $1`, [B.students[1].userId]); await pause();

await sql(upSql); await pause();
const at = async (memberId) => { const r = await sql(`SELECT licence_allocated_at AS at FROM organization_members WHERE id = $1`, [memberId]); await pause(); return !!r[0]?.at; };
const a1 = await at(A.students[0].memberId), a2 = await at(A.students[1].memberId);
const b1 = await at(B.students[0].memberId), b2 = await at(B.students[1].memberId);
rec("M-01", "a student with an assessment in progress gets a licence", a1, `A1=${a1}`);
rec("M-02", "control: a student with nothing in progress does not", !a2, `A2=${a2}`);
rec("M-03", "one free, two wanting: the most recent gets it, not both", b2 && !b1, `B2(recent)=${b2} B1(older)=${b1}`);

await sql(upSql); await pause();
const again = [await at(A.students[0].memberId), await at(A.students[1].memberId), await at(B.students[0].memberId), await at(B.students[1].memberId)];
rec("M-04", "a second run changes nothing", again.join() === [a1, a2, b1, b2].join(), `${again.join()}`);

const adm = new Session("adminA"); await adm.login(A.adminUsername, A.adminPassword);
const roster = await adm.get(`/api/admin/organizations/${A.orgId}/members`);
const row = Array.isArray(roster.body) ? roster.body.find((m) => m.id === A.students[0].memberId) : null;
rec("M-05", "the app reads the column afterwards", roster.status === 200 && row && "licenceAllocatedAt" in row, `roster=${roster.status}`);

const failed = results.filter((r) => !r.pass).length;
console.log(`\nmigration-050-dryrun: ${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
