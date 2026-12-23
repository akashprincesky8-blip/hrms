import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Training against a real embedded PostgreSQL (real migrations, including the
 * one-current-certificate partial index). Auth is mocked at the session
 * boundary; nominations are decided through the approval engine.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, cancelApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/training-nomination";
import { GET as listPrograms, POST as createProgram } from "../src/app/api/training/programs/route";
import { PATCH as patchProgram, DELETE as deleteProgram } from "../src/app/api/training/programs/[id]/route";
import { GET as listSessions, POST as createSession } from "../src/app/api/training/sessions/route";
import { GET as getSession, PATCH as patchSession } from "../src/app/api/training/sessions/[id]/route";
import { POST as recordAttendance } from "../src/app/api/training/sessions/[id]/attendance/route";
import { GET as listAssignments, POST as assign } from "../src/app/api/training/assignments/route";
import { PATCH as actOnAssignment } from "../src/app/api/training/assignments/[id]/route";
import { GET as listCertificates } from "../src/app/api/training/certificates/route";
import { GET as compliance } from "../src/app/api/training/compliance/route";
import { POST as retrainDue } from "../src/app/api/training/retrain/route";
import { GET as people } from "../src/app/api/training/people/route";
import { GET as listSkills, POST as createSkill } from "../src/app/api/training/skills/route";
import { DELETE as deleteSkill } from "../src/app/api/training/skills/[id]/route";
import { PUT as setLevel } from "../src/app/api/training/skills/levels/route";
import { GET as matrix } from "../src/app/api/training/skills/matrix/route";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";
import { addMonthsDateOnly } from "../src/lib/training";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const iso = (date: Date | null | undefined) => (date ? date.toISOString().slice(0, 10) : null);
const json = async (res: Response | Promise<Response>) => (await res).json();

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const W1: Who = { sub: "u-w1", role: "EMPLOYEE", employeeId: "e-w1" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", companyId: "c2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });
const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
  shared.db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

const program = (body: unknown) => createProgram(send("POST", "/api/training/programs", body), undefined);
const assignTo = (body: unknown) => assign(send("POST", "/api/training/assignments", body), undefined);
const act = (id: string, body: unknown) => actOnAssignment(send("PATCH", `/api/training/assignments/${id}`, body), ctx(id));
const localTime = (date: Date, hhmm: string) => `${iso(date)}T${hhmm}`;

describe("training", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let today: Date;
  let skillId: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-training-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }] });
    await db.location.createMany({ data: [{ id: "L1", companyId: "c", name: "Plant One" }, { id: "L2", companyId: "c", name: "Plant Two" }] });
    await db.department.createMany({ data: [{ id: "D1", companyId: "c", name: "Production", code: "PRD" }, { id: "D2", companyId: "c", name: "Quality", code: "QA" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-w1", "EMPLOYEE"), user("u-w2", "EMPLOYEE"), user("u-w3", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, extra: Record<string, unknown> = {}, companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, locationId: companyId === "c" ? "L1" : null, departmentId: companyId === "c" ? "D1" : null, ...extra });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin"), employee("e-hr", "u-hr"), employee("e-mgr", "u-mgr"), employee("e2-x", null, {}, "c2")] });
    await db.employee.createMany({ data: [
      employee("e-w1", "u-w1", { managerId: "e-mgr" }), employee("e-w2", "u-w2", { managerId: "e-mgr" }), employee("e-w3", "u-w3", { managerId: "e-mgr", departmentId: "D2" }),
      employee("e-w4", null, { locationId: "L2" }), employee("e-out", null, { status: "EXITED" }),
    ] });
    today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
  }, 180_000);

  beforeEach(() => as(HR));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("manages programmes and skills: HR only, references checked, delete refused once used", async () => {
    as(MGR);
    expect((await program({ title: "Forklift operation" })).status).toBe(403);
    expect((await createSkill(send("POST", "/api/training/skills", { name: "Forklift" }), undefined)).status).toBe(403);
    as(HR);
    const skill = await json(createSkill(send("POST", "/api/training/skills", { name: "Forklift", category: "MACHINE_OPS", targetLevel: 3 }), undefined));
    skillId = skill.skill.id;
    expect((await createSkill(send("POST", "/api/training/skills", { name: "Forklift" }), undefined)).status).toBe(409);
    expect((await program({ title: "Bad ref", skillId: "nope" })).status).toBe(404);
    const created = await program({ title: "Forklift operation", validityMonths: 12, skillId, isMandatory: true, category: "safety" });
    expect(created.status).toBe(201);
    const { program: p } = await created.json();
    expect(p).toMatchObject({ category: "SAFETY", durationHrs: 1, validityMonths: 12, skillId, isActive: true });
    // The skill is in use by a programme.
    expect((await deleteSkill(send("DELETE", `/api/training/skills/${skillId}`), ctx(skillId))).status).toBe(409);
    const draft = (await json(program({ title: "Draft course" }))).program;
    expect((await deleteProgram(send("DELETE", `/api/training/programs/${draft.id}`), ctx(draft.id))).status).toBe(200);
    const inactive = (await json(program({ title: "Old course", isActive: false }))).program;
    expect((await patchProgram(send("PATCH", `/api/training/programs/${inactive.id}`, { provider: "Vendor" }), ctx(inactive.id))).status).toBe(200);

    as(W1);
    const seen = await json(listPrograms(send("GET", "/api/training/programs"), undefined));
    expect(seen.programs.map((x: { title: string }) => x.title)).toEqual(["Forklift operation"]);
    expect(seen.viewer.canManage).toBe(false);
    expect((await json(listSkills(send("GET", "/api/training/skills"), undefined))).skills[0].programs).toHaveLength(1);
    as(OTHER);
    expect((await patchProgram(send("PATCH", `/api/training/programs/${p.id}`, { title: "Hijack" }), ctx(p.id))).status).toBe(404);
  });

  it("assigns directly, nominates through approval, and respects seats, plant and team scope", async () => {
    const p = (await json(program({ title: "First aid", validityMonths: 24 }))).program;
    const plant2 = (await json(program({ title: "Plant two induction", locationId: "L2" }))).program;
    const ts = await createSession(send("POST", "/api/training/sessions", { programId: p.id, startsAt: localTime(addCalendarDays(today, 3), "10:00"), endsAt: localTime(addCalendarDays(today, 3), "13:00"), capacity: 2, venue: "Hall A" }), undefined);
    expect(ts.status).toBe(201);
    const { session } = await ts.json();
    expect((await createSession(send("POST", "/api/training/sessions", { programId: p.id, startsAt: localTime(today, "10:00"), endsAt: localTime(today, "09:00"), capacity: 2 }), undefined)).status).toBe(400);

    // HR: direct assignment with a seat.
    const direct = await assignTo({ programId: p.id, employeeIds: ["e-w1"], sessionId: session.id });
    expect(direct.status).toBe(201);
    const [r1] = (await direct.json()).results;
    expect(r1).toMatchObject({ ok: true, status: "ASSIGNED" });
    expect((await assignTo({ programId: p.id, employeeIds: ["e-w1"] })).status).toBe(409);
    expect((await assignTo({ programId: plant2.id, employeeIds: ["e-w1"] })).status).toBe(409); // another plant
    expect((await assignTo({ programId: p.id, employeeIds: ["e-out"] })).status).toBe(409); // exited

    // Manager: nominates the team only, never themself.
    as(MGR);
    expect((await json(people(send("GET", "/api/training/people"), undefined))).people.map((x: { id: string; mode: string }) => `${x.id}:${x.mode}`).sort()).toEqual(["e-w1:NOMINATE", "e-w2:NOMINATE", "e-w3:NOMINATE"]);
    expect((await assignTo({ programId: p.id, employeeIds: ["e-hr"] })).status).toBe(404);
    expect((await assignTo({ programId: p.id, employeeIds: ["e-mgr"] })).status).toBe(403);
    const nominated = await assignTo({ programId: p.id, employeeIds: ["e-w2", "e-w3"], sessionId: session.id });
    const nom = await nominated.json();
    expect(nom).toMatchObject({ nominated: 1, failed: 1 }); // the second seat holder fills the session
    const w2 = await shared.db.trainingAssignment.findUniqueOrThrow({ where: { programId_employeeId: { programId: p.id, employeeId: "e-w2" } } });
    expect([w2.status, w2.sessionId, w2.nominatedById]).toEqual(["NOMINATED", session.id, "u-mgr"]);
    expect(nom.results.find((r: { employeeId: string }) => r.employeeId === "e-w3").error).toMatch(/full/);
    const approval = await shared.db.approvalRequest.findUniqueOrThrow({ where: { id: w2.approvalRequestId! } });
    expect([approval.module, approval.entityType, approval.status]).toEqual(["TRAINING_NOMINATION", "TrainingAssignment", "PENDING"]);
    // HR cannot record a result while the nomination waits.
    as(HR);
    expect((await act(w2.id, { action: "result", attended: true, result: "PASSED" })).status).toBe(409);

    await decide(HR, approval.id, "APPROVE");
    const approved = await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: w2.id } });
    expect([approved.status, approved.sessionId]).toEqual(["ASSIGNED", session.id]);
    expect(await shared.db.notification.count({ where: { userId: "u-w2", title: { contains: "Training assigned" } } })).toBe(1);

    // Rejection frees the row; a new nomination reuses it.
    as(MGR);
    const w3 = (await json(assignTo({ programId: p.id, employeeIds: ["e-w3"] }))).results[0];
    const w3row = await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: w3.assignmentId } });
    await decide(HR, w3row.approvalRequestId!, "REJECT", "Not this quarter");
    expect((await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: w3row.id } })).status).toBe("REJECTED");
    const again = (await json(assignTo({ programId: p.id, employeeIds: ["e-w3"] }))).results[0];
    expect(again.assignmentId).toBe(w3row.id);
    const againRow = await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: w3row.id } });
    await shared.db.$transaction((tx) => cancelApproval(tx, { requestId: againRow.approvalRequestId!, session: sessionOf(MGR), reason: "Withdrawn" }));
    expect((await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: w3row.id } })).status).toBe("CANCELLED");

    // Lists are scoped: the employee sees only their own, the session shows seats left.
    as(W1);
    const mine = await json(listAssignments(send("GET", "/api/training/assignments"), undefined));
    expect(mine.assignments.map((a: { employeeId: string }) => a.employeeId)).toEqual(["e-w1"]);
    expect((await assignTo({ programId: p.id, employeeIds: ["e-w1"] })).status).toBe(403);
    const sessions = await json(listSessions(send("GET", "/api/training/sessions"), undefined));
    expect(sessions.sessions.find((s: { id: string }) => s.id === session.id)).toMatchObject({ seatsTaken: 2, seatsLeft: 0, mine: { status: "ASSIGNED" } });
    as(HR);
    const detail = await json(getSession(send("GET", `/api/training/sessions/${session.id}`), ctx(session.id)));
    expect(detail.roster.map((r: { employeeId: string }) => r.employeeId).sort()).toEqual(["e-w1", "e-w2"]);
    // Cancelling the session releases both seats; the assignments stay open.
    expect((await patchSession(send("PATCH", `/api/training/sessions/${session.id}`, { action: "cancel", reason: "Trainer unavailable" }), ctx(session.id))).status).toBe(200);
    expect((await shared.db.trainingAssignment.findMany({ where: { programId: p.id, status: "ASSIGNED" } })).map((a) => a.sessionId)).toEqual([null, null]);
  });

  it("issues a certificate on pass with validity and skill, supersedes it on retraining, and keeps history", async () => {
    const p = (await json(program({ title: "Crane safety", validityMonths: 12, skillId, isMandatory: true }))).program;
    const past = await json(createSession(send("POST", "/api/training/sessions", { programId: p.id, startsAt: localTime(addCalendarDays(today, -2), "09:00"), endsAt: localTime(addCalendarDays(today, -2), "17:00"), capacity: 10 }), undefined));
    const res = await json(assignTo({ programId: p.id, employeeIds: ["e-w1", "e-w2", "e-hr"], sessionId: past.session.id }));
    expect(res.assigned).toBe(3);
    const [a1, a2, aHr] = res.results.map((r: { assignmentId: string }) => r.assignmentId);

    // Nobody records their own result; a failed or absent one stays open.
    expect((await act(aHr, { action: "result", attended: true, result: "PASSED" })).status).toBe(403);
    expect((await act(a2, { action: "result", attended: false, result: "PASSED" })).status).toBe(400);
    expect((await act(a1, { action: "result", attended: true, result: "PASSED", certifiedOn: iso(addCalendarDays(today, 1)) })).status).toBe(400);

    const sheet = await recordAttendance(send("POST", `/api/training/sessions/${past.session.id}/attendance`, {
      certifiedOn: iso(addCalendarDays(today, -2)),
      results: [{ assignmentId: a1, attended: true, result: "PASSED", score: 88.5 }, { assignmentId: a2, attended: true, result: "FAILED", score: 31 }],
    }), ctx(past.session.id));
    expect(sheet.status).toBe(200);
    const certifiedOn = addCalendarDays(today, -2);
    const cert1 = await shared.db.trainingCertificate.findFirstOrThrow({ where: { employeeId: "e-w1", programId: p.id } });
    expect([iso(cert1.certifiedOn), iso(cert1.expiresOn), Number(cert1.score), cert1.supersededAt, cert1.sessionId]).toEqual([iso(certifiedOn), iso(addMonthsDateOnly(certifiedOn, 12)), 88.5, null, past.session.id]);
    expect(cert1.certificateNo).toMatch(/^TC-\d{8}-[A-Z0-9]{6}$/);
    const level = await shared.db.employeeSkill.findUniqueOrThrow({ where: { employeeId_skillId: { employeeId: "e-w1", skillId } } });
    expect([level.level, iso(level.certifiedAt), iso(level.expiryAt)]).toEqual([3, iso(certifiedOn), iso(cert1.expiresOn)]);
    expect((await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: a2 } })).status).toBe("FAILED");
    expect((await act(a1, { action: "result", attended: true, result: "PASSED" })).status).toBe(409); // already passed

    // Retraining opens only near expiry (certificate lead time, default 30 days).
    expect((await act(a1, { action: "retrain" })).status).toBe(409);
    await shared.db.trainingCertificate.update({ where: { id: cert1.id }, data: { expiresOn: addCalendarDays(today, 10) } });
    const listed = await json(listAssignments(send("GET", `/api/training/assignments?programId=${p.id}`), undefined));
    expect(listed.assignments.find((a: { id: string }) => a.id === a1)).toMatchObject({ retrainDue: true, certificate: { state: "DUE" } });
    expect((await act(a1, { action: "retrain" })).status).toBe(200);
    const reopened = await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: a1 } });
    expect([reopened.status, reopened.completedAt, reopened.attended, reopened.sessionId, iso(reopened.dueDate)]).toEqual(["ASSIGNED", null, null, null, iso(addCalendarDays(today, 10))]);
    // The old certificate stays current until the new one supersedes it.
    expect((await shared.db.trainingCertificate.findUniqueOrThrow({ where: { id: cert1.id } })).supersededAt).toBeNull();

    expect((await act(a1, { action: "result", attended: true, result: "PASSED", certificateNo: "CR-2", skillLevel: 4 })).status).toBe(200);
    const certs = await shared.db.trainingCertificate.findMany({ where: { employeeId: "e-w1", programId: p.id }, orderBy: { createdAt: "asc" } });
    expect(certs).toHaveLength(2);
    expect(certs[0].supersededAt).not.toBeNull();
    expect([certs[1].supersededAt, certs[1].certificateNo, iso(certs[1].expiresOn)]).toEqual([null, "CR-2", iso(addMonthsDateOnly(today, 12))]);
    expect((await shared.db.employeeSkill.findUniqueOrThrow({ where: { employeeId_skillId: { employeeId: "e-w1", skillId } } })).level).toBe(4);
    // The database refuses a second current certificate.
    await expect(shared.db.trainingCertificate.create({ data: { companyId: "c", employeeId: "e-w1", programId: p.id, certifiedOn: today, issuedById: "u-hr" } })).rejects.toMatchObject({ code: "P2002" });

    as(W1);
    const mine = await json(listCertificates(send("GET", "/api/training/certificates?view=mine&history=1"), undefined));
    expect(mine.certificates.filter((c: { programId: string }) => c.programId === p.id).map((c: { state: string }) => c.state)).toEqual(["VALID", "SUPERSEDED"]);
    expect((await act(a1, { action: "retrain" })).status).toBe(403);

    // Bulk "retrain due" reopens every due or expired one in scope.
    as(HR);
    await shared.db.trainingCertificate.update({ where: { id: certs[1].id }, data: { expiresOn: addCalendarDays(today, -1) } });
    const bulk = await json(retrainDue(send("POST", "/api/training/retrain", { programId: p.id }), undefined));
    expect(bulk).toMatchObject({ reopened: 1, skipped: [] });
    expect((await shared.db.trainingAssignment.findUniqueOrThrow({ where: { id: a1 } })).status).toBe("ASSIGNED");
  });

  it("lists mandatory programme gaps per employee in scope", async () => {
    const p = (await json(program({ title: "Fire drill", isMandatory: true, validityMonths: 6 }))).program;
    await program({ title: "Plant two only", isMandatory: true, locationId: "L2" });
    const a = (await json(assignTo({ programId: p.id, employeeIds: ["e-w2"] }))).results[0];
    await act(a.assignmentId, { action: "result", attended: true, result: "PASSED" });
    const expired = (await json(assignTo({ programId: p.id, employeeIds: ["e-w3"] }))).results[0];
    await act(expired.assignmentId, { action: "result", attended: true, result: "PASSED" });
    await shared.db.trainingCertificate.updateMany({ where: { employeeId: "e-w3", programId: p.id }, data: { expiresOn: addCalendarDays(today, -1) } });

    const report = await json(compliance(send("GET", `/api/training/compliance?programId=${p.id}`), undefined));
    expect(report.summary[0]).toMatchObject({ title: "Fire drill", required: 7, compliant: 1, missing: 5, expired: 1 });
    expect(report.gaps.find((g: { employee: { id: string } }) => g.employee.id === "e-w3")).toMatchObject({ state: "EXPIRED" });
    expect(report.gaps.some((g: { employee: { id: string } }) => g.employee.id === "e-out")).toBe(false);
    const all = await json(compliance(send("GET", "/api/training/compliance"), undefined));
    expect(all.summary.find((s: { title: string }) => s.title === "Plant two only")).toMatchObject({ required: 1, missing: 1 });

    as(MGR);
    const team = await json(compliance(send("GET", `/api/training/compliance?programId=${p.id}`), undefined));
    expect(team.summary[0]).toMatchObject({ required: 4, compliant: 1 });
    as(W1);
    const own = await json(compliance(send("GET", `/api/training/compliance?programId=${p.id}`), undefined));
    expect(own.gaps.map((g: { employee: { id: string } }) => g.employee.id)).toEqual(["e-w1"]);
  });

  it("builds the skill matrix with gaps to the target per department", async () => {
    const weld = (await json(createSkill(send("POST", "/api/training/skills", { name: "Welding", targetLevel: 4 }), undefined))).skill;
    expect((await setLevel(send("PUT", "/api/training/skills/levels", { employeeId: "e-w2", skillId: weld.id, level: 4 }), undefined)).status).toBe(200);
    expect((await setLevel(send("PUT", "/api/training/skills/levels", { employeeId: "e-w3", skillId: weld.id, level: 2, expiryAt: iso(addCalendarDays(today, -5)) }), undefined)).status).toBe(200);
    expect((await setLevel(send("PUT", "/api/training/skills/levels", { employeeId: "e-hr", skillId: weld.id, level: 5 }), undefined)).status).toBe(403);
    expect((await setLevel(send("PUT", "/api/training/skills/levels", { employeeId: "e-w2", skillId: weld.id, level: 9 }), undefined)).status).toBe(400);
    as(MGR);
    expect((await setLevel(send("PUT", "/api/training/skills/levels", { employeeId: "e-w2", skillId: weld.id, level: 5 }), undefined)).status).toBe(403);
    const team = await json(matrix(send("GET", "/api/training/skills/matrix?groupBy=department"), undefined));
    const production = team.gaps.find((g: { groupId: string }) => g.groupId === "D1").skills.find((s: { skillId: string }) => s.skillId === weld.id);
    expect(production).toMatchObject({ belowTarget: 2, atTarget: 1, totalGap: 8 }); // mgr 0, w1 0 -> gap 4 each; w2 at 4
    const quality = team.gaps.find((g: { groupId: string }) => g.groupId === "D2").skills.find((s: { skillId: string }) => s.skillId === weld.id);
    expect(quality).toMatchObject({ belowTarget: 1, totalGap: 4 }); // w3's level expired
    const w3 = team.rows.find((r: { employee: { id: string } }) => r.employee.id === "e-w3").cells.find((c: { skillId: string }) => c.skillId === weld.id);
    expect(w3).toMatchObject({ level: 2, effective: 0, expired: true });
    as(HR);
    const byPlant = await json(matrix(send("GET", "/api/training/skills/matrix?groupBy=plant"), undefined));
    expect(byPlant.gaps.map((g: { groupName: string }) => g.groupName)).toEqual(["Plant One", "Plant Two"]);
  });
});
