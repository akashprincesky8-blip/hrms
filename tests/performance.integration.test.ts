import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Appraisal cycle end to end against the real migrations on a throwaway
// embedded PostgreSQL: cycle -> goals -> self -> manager -> calibration ->
// APPRAISAL approval -> INCREMENT proposed through proposeIncrement.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import { companyDay } from "../src/lib/lifecycle";
import { GET as listCycles, POST as createCycle } from "../src/app/api/performance/cycles/route";
import { GET as getCycle, PATCH as patchCycle, POST as cycleAction, DELETE as deleteCycle } from "../src/app/api/performance/cycles/[id]/route";
import { GET as listAppraisals, POST as launch } from "../src/app/api/performance/appraisals/route";
import { GET as getAppraisal, POST as appraisalAction } from "../src/app/api/performance/appraisals/[id]/route";
import { PUT as saveGoals, POST as goalAction } from "../src/app/api/performance/goals/route";

type Who = { sub: string; role: string; employeeId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: "c", employeeId: who.employeeId });
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const MGR2: Who = { sub: "u-mgr2", role: "MANAGER", employeeId: "e-mgr2" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-1" };

const iso = (date: Date) => date.toISOString().slice(0, 10);
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

const WEIGHTAGE = { goals: 60, competencies: 40 };
const SLABS = [
  { min: 0, max: 50, label: "Below", rating: 1, incrementPercent: 0 },
  { min: 50, max: 75, label: "Meets", rating: 2, incrementPercent: 6 },
  { min: 75, max: 100, label: "Exceeds", rating: 3, incrementPercent: 10 },
];

describe("performance appraisals (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let nextMonth: Date;
  let cycleId = "";
  let appraisalId = "";
  let otherAppraisalId = "";

  const call = async (who: Who, fn: (r: Request, c: never) => Promise<Response>, method: string, path: string, body?: unknown, c?: unknown) => {
    actAs(who);
    return json(await fn(req(method, path, body), c as never));
  };
  const act = (who: Who, id: string, body: Record<string, unknown>) => call(who, appraisalAction, "POST", `/api/performance/appraisals/${id}`, body, ctx(id));
  const phase = (action: string) => call(HR, cycleAction, "POST", `/api/performance/cycles/${cycleId}`, { action }, ctx(cycleId));
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-performance-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.location.create({ data: { id: "plant-a", companyId: "c", name: "Plant A" } });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-mgr2", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE")] });
    await db.salaryStructure.create({ data: { id: "s-staff", companyId: "c", name: "Staff", componentsJson: [], isDefault: true } });
    const employee = (id: string, userId: string | null, managerId: string | null) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, managerId, locationId: "plant-a", baseSalary: 30000 });
    await db.employee.createMany({ data: [employee("e-mgr", "u-mgr", null), employee("e-mgr2", "u-mgr2", null), employee("e-hr", "u-hr", null)] });
    await db.employee.createMany({ data: [employee("e-1", "u-emp", "e-mgr"), employee("e-2", "u-emp2", "e-mgr2")] });
    for (const employeeId of ["e-1", "e-2"]) await db.employeeSalary.create({ data: { employeeId, structureId: "s-staff", basicAmount: 30000, effectiveFrom: new Date("2020-01-01") } });
    const today = await companyDay("c", db);
    nextMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("lets HR create a cycle with validated weightage and slabs", async () => {
    const base = { name: "FY 2026", periodFrom: "2026-01-01", periodTo: "2026-12-31" };
    expect((await call(MGR, createCycle, "POST", "/api/performance/cycles", { ...base, weightage: WEIGHTAGE, slabs: SLABS })).status).toBe(403);
    const badWeight = await call(HR, createCycle, "POST", "/api/performance/cycles", { ...base, weightage: { goals: 60, competencies: 30 }, slabs: SLABS });
    expect(badWeight.status).toBe(400);
    expect(badWeight.body.error).toMatch(/total 100/);
    const gap = await call(HR, createCycle, "POST", "/api/performance/cycles", { ...base, weightage: WEIGHTAGE, slabs: [SLABS[0], { ...SLABS[1], min: 55 }, SLABS[2]] });
    expect(gap.status).toBe(400);
    expect(gap.body.error).toMatch(/gap/);
    const created = await call(HR, createCycle, "POST", "/api/performance/cycles", { ...base, weightage: { goals: 50, competencies: 50 }, slabs: SLABS });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    cycleId = created.body.cycle.id;
    expect(created.body.cycle.status).toBe("DRAFT");

    // Employees do not see draft cycles; nor increment percentages later.
    expect((await call(EMP, listCycles, "GET", "/api/performance/cycles")).body.cycles).toHaveLength(0);
  });

  it("launches for employees in scope and opens the cycle", async () => {
    expect((await call(MGR, launch, "POST", "/api/performance/appraisals", { cycleId })).status).toBe(403);
    const launched = await call(HR, launch, "POST", "/api/performance/appraisals", { cycleId });
    expect(launched.status, JSON.stringify(launched.body)).toBe(201);
    // Everyone but HR themself (no self-calibration).
    expect(launched.body).toEqual({ launched: 4, skipped: 0 });
    expect((await call(HR, launch, "POST", "/api/performance/appraisals", { cycleId })).body).toEqual({ launched: 0, skipped: 4 });
    const rows = await db.appraisal.findMany({ where: { cycleId } });
    const mine = rows.find((r) => r.employeeId === "e-1")!;
    expect(mine).toMatchObject({ companyId: "c", status: "GOAL_SETTING", managerUserId: "u-mgr", cycleName: "FY 2026" });
    appraisalId = mine.id;
    otherAppraisalId = rows.find((r) => r.employeeId === "e-2")!.id;

    expect((await phase("start-review")).status).toBe(409);
    const opened = await phase("open");
    expect(opened.status).toBe(200);
    expect(opened.body.cycle.status).toBe("OPEN");
    expect(await db.notification.count({ where: { userId: "u-emp", type: "PERFORMANCE" } })).toBe(1);
    expect((await call(HR, deleteCycle, "DELETE", `/api/performance/cycles/${cycleId}`, undefined, ctx(cycleId))).status).toBe(409);

    const cycles = await call(EMP, listCycles, "GET", "/api/performance/cycles");
    expect(cycles.body.cycles[0].slabs[0].incrementPercent).toBeUndefined();
    const lists = await call(MGR, listAppraisals, "GET", "/api/performance/appraisals");
    expect(lists.body.team.map((a: { id: string }) => a.id)).toEqual([appraisalId]);
  });

  it("allows weightage changes while open", async () => {
    const patched = await call(HR, patchCycle, "PATCH", `/api/performance/cycles/${cycleId}`, { name: "FY 2026", periodFrom: "2026-01-01", periodTo: "2026-12-31", weightage: WEIGHTAGE, slabs: SLABS }, ctx(cycleId));
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body.cycle.weightage).toEqual([{ key: "goals", label: "Goals", weight: 60 }, { key: "competencies", label: "Competencies", weight: 40 }]);
  });

  it("runs the goal sheet: employee drafts and submits, only the reporting manager approves", async () => {
    const draft = await call(EMP, saveGoals, "PUT", "/api/performance/goals", { appraisalId, goals: [
      { title: "Line output", kra: "Production", target: "98 percent OEE", weightage: 70 },
      { title: "Zero defects", weightage: 20 },
    ] });
    expect(draft.status, JSON.stringify(draft.body)).toBe(200);
    expect((await call(EMP, goalAction, "POST", "/api/performance/goals", { appraisalId, action: "submit" })).body.error).toMatch(/total 100 \(now 90\)/);
    const [g1, g2] = draft.body.goals;
    expect((await call(EMP, saveGoals, "PUT", "/api/performance/goals", { appraisalId, goals: [{ ...g1, weightage: 60 }, { ...g2, weightage: 40 }] })).status).toBe(200);
    expect((await call(EMP, goalAction, "POST", "/api/performance/goals", { appraisalId, action: "submit" })).status).toBe(200);
    // The employee can no longer edit; another employee's appraisal is invisible to them.
    expect((await call(EMP, saveGoals, "PUT", "/api/performance/goals", { appraisalId, goals: [] })).status).toBe(409);
    expect((await call(EMP, goalAction, "POST", "/api/performance/goals", { appraisalId: otherAppraisalId, action: "submit" })).status).toBe(404);
    expect((await call(EMP, goalAction, "POST", "/api/performance/goals", { appraisalId, action: "approve" })).status).toBe(403);
    expect((await call(MGR2, goalAction, "POST", "/api/performance/goals", { appraisalId, action: "approve" })).status).toBe(404);

    expect((await call(MGR, goalAction, "POST", "/api/performance/goals", { appraisalId, action: "return", note: "Add a safety goal" })).status).toBe(200);
    expect((await db.appraisal.findUniqueOrThrow({ where: { id: appraisalId } })).status).toBe("GOAL_SETTING");
    expect((await call(EMP, goalAction, "POST", "/api/performance/goals", { appraisalId, action: "submit" })).status).toBe(200);
    const approved = await call(MGR, goalAction, "POST", "/api/performance/goals", { appraisalId, action: "approve" });
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.status).toBe("GOALS_APPROVED");
    expect(await db.goal.count({ where: { appraisalId, status: "APPROVED", companyId: "c", cycleId, employeeId: "e-1" } })).toBe(2);

    // e-2's manager sets and approves a sheet they wrote.
    expect((await call(MGR2, saveGoals, "PUT", "/api/performance/goals", { appraisalId: otherAppraisalId, goals: [{ title: "Dispatch on time", weightage: 100 }] })).status).toBe(200);
    expect((await call(MGR2, goalAction, "POST", "/api/performance/goals", { appraisalId: otherAppraisalId, action: "approve" })).status).toBe(200);
  });

  it("locks weightage and slabs once reviews start", async () => {
    expect((await act(EMP, appraisalId, { action: "self-review", goals: [], submit: false })).status).toBe(409);
    expect((await phase("start-review")).status).toBe(200);
    const body = { name: "FY 2026", periodFrom: "2026-01-01", periodTo: "2026-12-31", weightage: { goals: 70, competencies: 30 }, slabs: SLABS };
    const locked = await call(HR, patchCycle, "PATCH", `/api/performance/cycles/${cycleId}`, body, ctx(cycleId));
    expect(locked.status).toBe(409);
    expect(locked.body.error).toMatch(/locked/);
    const slabsLocked = await call(HR, patchCycle, "PATCH", `/api/performance/cycles/${cycleId}`, { ...body, weightage: WEIGHTAGE, slabs: SLABS.map((s) => ({ ...s, incrementPercent: s.incrementPercent + 1 })) }, ctx(cycleId));
    expect(slabsLocked.status).toBe(409);
    // Reordered but equal weightage, plus a rename, is fine.
    const renamed = await call(HR, patchCycle, "PATCH", `/api/performance/cycles/${cycleId}`, { ...body, name: "FY 2026 annual", weightage: { competencies: 40, goals: 60 } }, ctx(cycleId));
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect((await db.appraisal.findUniqueOrThrow({ where: { id: appraisalId } })).cycleName).toBe("FY 2026 annual");
  });

  it("takes the self review, then the manager review (reporting line only)", async () => {
    const goals = await db.goal.findMany({ where: { appraisalId }, orderBy: { createdAt: "asc" } });
    expect((await act(MGR, appraisalId, { action: "manager-review", goals: [], components: {} })).status).toBe(409);
    expect((await act(MGR, appraisalId, { action: "self-review", goals: [], submit: false })).status).toBe(403);
    const incomplete = await act(EMP, appraisalId, { action: "self-review", goals: [{ id: goals[0].id, score: 90 }], submit: true });
    expect(incomplete.status).toBe(400);
    // A saved draft stays private to the employee until submitted.
    expect((await act(EMP, appraisalId, { action: "self-review", goals: [{ id: goals[0].id, score: 88 }], submit: false })).status).toBe(200);
    const peek = await call(MGR, getAppraisal, "GET", `/api/performance/appraisals/${appraisalId}`, undefined, ctx(appraisalId));
    expect(peek.body.self).toBeNull();
    expect(peek.body.goals[0].selfScore).toBeNull();
    expect(peek.body.viewer.can.managerReview).toBe(false);
    const self = await act(EMP, appraisalId, { action: "self-review", goals: [{ id: goals[0].id, score: 90 }, { id: goals[1].id, score: 80 }], components: { competencies: 85 }, comments: "Strong year", submit: true });
    expect(self.status, JSON.stringify(self.body)).toBe(200);
    expect(self.body.status).toBe("SELF_SUBMITTED");
    // (90*60 + 80*40)/100 = 86 -> 86*0.6 + 85*0.4 = 85.6
    expect(self.body.score.score).toBe(85.6);
    expect(Number((await db.appraisal.findUniqueOrThrow({ where: { id: appraisalId } })).selfRating)).toBe(3);

    // A manager who is not the reporting manager cannot review.
    const outsider = await act(MGR2, appraisalId, { action: "manager-review", goals: [{ id: goals[0].id, score: 50 }], components: { competencies: 50 }, submit: true });
    expect(outsider.status).toBe(403);
    expect((await call(MGR2, getAppraisal, "GET", `/api/performance/appraisals/${appraisalId}`, undefined, ctx(appraisalId))).status).toBe(404);

    const half = await act(MGR, appraisalId, { action: "manager-review", goals: [{ id: goals[0].id, score: 70 }], components: {}, submit: true });
    expect(half.status).toBe(400);
    expect(half.body.error).toMatch(/Goal: Zero defects, Competencies/);
    const review = await act(MGR, appraisalId, { action: "manager-review", goals: [{ id: goals[0].id, score: 70 }, { id: goals[1].id, score: 60 }], components: { competencies: 75 }, strengths: "Reliable", improvements: "Documentation", submit: true });
    expect(review.status, JSON.stringify(review.body)).toBe(200);
    // goals = (70*60 + 60*40)/100 = 66 -> 66*0.6 + 75*0.4 = 39.6 + 30 = 69.6 -> "Meets"
    expect(review.body.score.score).toBe(69.6);
    expect(review.body.score.working).toEqual(["Goals: 66 x 60% = 39.6", "Competencies: 75 x 40% = 30", "Total: 69.6"]);
    const row = await db.appraisal.findUniqueOrThrow({ where: { id: appraisalId } });
    expect([row.status, Number(row.goalScore), Number(row.competencyScore), Number(row.managerRating), row.managerUserId]).toEqual(["CALIBRATION", 66, 75, 2, "u-mgr"]);

    // Before approval the employee sees their self review but not the manager's scores.
    const view = await call(EMP, getAppraisal, "GET", `/api/performance/appraisals/${appraisalId}`, undefined, ctx(appraisalId));
    expect(view.status).toBe(200);
    expect(view.body.manager).toBeNull();
    expect(view.body.self.score).toBe(85.6);
    expect(view.body.goals.every((g: { managerScore: number | null }) => g.managerScore === null)).toBe(true);
  });

  it("calibrates with the slab increment, refuses unexplained overrides, and shows the distribution", async () => {
    expect((await act(HR, appraisalId, { action: "calibrate" })).status).toBe(409);
    expect((await phase("start-calibration")).status).toBe(200);
    expect((await act(MGR, appraisalId, { action: "calibrate" })).status).toBe(403);
    expect((await act(HR, appraisalId, { action: "calibrate", incrementPct: 9 })).body.error).toMatch(/reason/);
    expect((await act(HR, appraisalId, { action: "calibrate", score: 80 })).body.error).toMatch(/reason/);
    const midMonth = new Date(Date.UTC(nextMonth.getUTCFullYear(), nextMonth.getUTCMonth(), 15));
    expect((await act(HR, appraisalId, { action: "calibrate", effectiveFrom: iso(midMonth) })).body.error).toMatch(/first day of a month/);
    expect((await act(HR, appraisalId, { action: "submit" })).status).toBe(409);

    const calibrated = await act(HR, appraisalId, { action: "calibrate", effectiveFrom: iso(nextMonth) });
    expect(calibrated.status, JSON.stringify(calibrated.body)).toBe(200);
    expect(calibrated.body.final).toMatchObject({ computedScore: 69.6, score: 69.6, slabLabel: "Meets", rating: 2, slabIncrementPct: 6, incrementPct: 6, incrementOverridden: false, effectiveFrom: iso(nextMonth) });
    const row = await db.appraisal.findUniqueOrThrow({ where: { id: appraisalId } });
    expect([Number(row.finalRating), Number(row.recommendedIncrementPct)]).toEqual([2, 6]);

    const grid = await call(HR, getCycle, "GET", `/api/performance/cycles/${cycleId}`, undefined, ctx(cycleId));
    expect(grid.status).toBe(200);
    const mine = grid.body.appraisals.find((a: { id: string }) => a.id === appraisalId);
    expect(mine).toMatchObject({ managerScore: 69.6, finalScore: 69.6, slab: "Meets", recommendedIncrementPct: 6 });
    expect(grid.body.distribution.final.slabs.map((s: { label: string; count: number }) => [s.label, s.count])).toEqual([["Below", 0], ["Meets", 1], ["Exceeds", 0]]);
    expect(grid.body.distribution.final.unscored).toBe(3);
    expect((await call(MGR, getCycle, "GET", `/api/performance/cycles/${cycleId}`, undefined, ctx(cycleId))).body.appraisals).toBeUndefined();
  });

  it("sends the appraisal for approval; a rejection returns it to calibration with the note", async () => {
    const submitted = await act(HR, appraisalId, { action: "submit" });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect(submitted.body.status).toBe("PENDING_APPROVAL");
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: submitted.body.approvalRequestId } });
    expect(approval).toMatchObject({ module: "APPRAISAL", entityType: "Appraisal", entityId: appraisalId, subjectEmployeeId: "e-1", requesterUserId: "u-hr", status: "PENDING" });
    expect(approval.title).not.toMatch(/Meets|Exceeds|%/);
    expect((await phase("close")).status).toBe(409);

    await decide(ADMIN, approval.id, "REJECT", "Recheck the competency score");
    const back = await db.appraisal.findUniqueOrThrow({ where: { id: appraisalId } });
    expect(back.status).toBe("CALIBRATION");
    expect((back.scoreJson as { calibration: { rejectionNote: string } }).calibration.rejectionNote).toBe("Recheck the competency score");
    expect(await db.salaryIncrement.count({ where: { employeeId: "e-1" } })).toBe(0);
  });

  it("approval finalises the rating and proposes the increment through the increment flow", async () => {
    const recalibrated = await act(HR, appraisalId, { action: "calibrate", score: 76, scoreReason: "Calibration panel moved the score up", effectiveFrom: iso(nextMonth) });
    expect(recalibrated.status, JSON.stringify(recalibrated.body)).toBe(200);
    expect(recalibrated.body.final).toMatchObject({ score: 76, scoreOverridden: true, slabLabel: "Exceeds", incrementPct: 10 });
    const submitted = await act(HR, appraisalId, { action: "submit" });
    expect(submitted.status).toBe(200);
    // HR submitted, so HR cannot decide it.
    await expect(decide(HR, submitted.body.approvalRequestId, "APPROVE")).rejects.toThrow(/your own request/);
    await decide(ADMIN, submitted.body.approvalRequestId, "APPROVE");

    const row = await db.appraisal.findUniqueOrThrow({ where: { id: appraisalId } });
    expect(row.status).toBe("APPROVED");
    expect(row.incrementId).toBeTruthy();
    const increment = await db.salaryIncrement.findUniqueOrThrow({ where: { id: row.incrementId! } });
    expect(increment).toMatchObject({ employeeId: "e-1", kind: "INCREMENT", status: "PENDING", sourceRef: `appraisal:${appraisalId}`, requestedById: "u-hr" });
    expect(iso(increment.effectiveFrom)).toBe(iso(nextMonth));
    expect([Number(increment.oldBasic), Number(increment.newBasic), Number(increment.percent)]).toEqual([30000, 33000, 10]);
    const incrementApproval = await db.approvalRequest.findUniqueOrThrow({ where: { id: increment.approvalRequestId! } });
    expect(incrementApproval).toMatchObject({ module: "INCREMENT", status: "PENDING" });
    // Salary itself is untouched until the increment's own approval.
    expect(await db.salaryRevision.count({ where: { employeeId: "e-1" } })).toBe(0);

    // Now the employee sees the final rating (never the increment percent).
    const view = await call(EMP, getAppraisal, "GET", `/api/performance/appraisals/${appraisalId}`, undefined, ctx(appraisalId));
    expect(view.body.final).toEqual({ score: 76, label: "Exceeds", rating: 3 });
    expect(view.body.manager.score).toBe(69.6);
    expect(view.body.cycle.slabs[0].incrementPercent).toBeUndefined();
    const mine = await call(EMP, listAppraisals, "GET", "/api/performance/appraisals");
    expect(mine.body.mine[0]).toMatchObject({ id: appraisalId, status: "APPROVED", final: { label: "Exceeds", rating: 3 } });

    expect((await phase("close")).status).toBe(200);
    expect((await act(HR, otherAppraisalId, { action: "calibrate" })).status).toBe(409);
  });
});
