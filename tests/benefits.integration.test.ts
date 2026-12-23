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
 * Benefit plans and enrolments against a real embedded PostgreSQL (real
 * migrations, including the one-live-enrolment partial index). Auth is mocked
 * at the session boundary; approvals are decided through the engine.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/benefit-enrolment";
import { benefitCode, benefitDeductions, coveredDays, proratedPremium } from "../src/lib/benefits";
import { GET as listPlans, POST as createPlan } from "../src/app/api/benefits/plans/route";
import { PATCH as patchPlan, DELETE as deletePlan } from "../src/app/api/benefits/plans/[id]/route";
import { GET as listEnrolments, POST as enrol } from "../src/app/api/benefits/enrolments/route";
import { GET as getEnrolment, PATCH as actOnEnrolment } from "../src/app/api/benefits/enrolments/[id]/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const d = (value: string) => new Date(`${value}T00:00:00.000Z`);

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_PLANT: Who = { sub: "u-hrp", role: "HR", employeeId: "e-hrp" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const EMP2: Who = { sub: "u-emp2", role: "EMPLOYEE", employeeId: "e-emp2" };
const OTHER: Who = { sub: "u2-admin", role: "ADMIN", employeeId: "e2-x", companyId: "c2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });
const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
  shared.db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));

const planBody = (over: Record<string, unknown> = {}) => ({
  name: `Plan ${Math.random().toString(36).slice(2, 8)}`, kind: "GROUP_HEALTH", provider: "Insurer", employeeMonthly: 300, employerMonthly: 600,
  coverFrom: "2026-01-01", maxDependants: 2, notes: "HR only", ...over,
});
async function newPlan(over: Record<string, unknown> = {}) {
  as(HR);
  const res = await createPlan(send("POST", "/api/benefits/plans", planBody(over)), undefined);
  expect(res.status).toBe(201);
  return (await res.json()).plan as { id: string; name: string };
}
const enrolAs = async (who: Who, body: Record<string, unknown>) => { as(who); return enrol(send("POST", "/api/benefits/enrolments", body), undefined); };
const row = (id: string) => shared.db.benefitEnrolment.findUniqueOrThrow({ where: { id } });

describe("benefit plans and enrolments", () => {
  let pg: EmbeddedPostgres;
  let dir: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-benefits-test-"));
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
    await db.location.createMany({ data: [{ id: "loc-a", companyId: "c", name: "Plant A" }, { id: "loc-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u-hrp", "HR"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, companyId = "c", locationId: string | null = "loc-a") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, locationId });
    await db.employee.createMany({ data: [
      employee("e-admin", "u-admin"), employee("e-admin2", "u-admin2"), employee("e-hr", "u-hr"), employee("e-hrp", "u-hrp"),
      employee("e-emp", "u-emp"), employee("e-emp2", "u-emp2", "c", "loc-b"), employee("e-noone", null), employee("e2-x", "u2-admin", "c2", null),
    ] });
    await db.userPlantAccess.create({ data: { userId: "u-hrp", locationId: "loc-a" } });
  }, 180_000);

  beforeEach(() => as(ADMIN));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("lets HR manage plans with validation and shows employees only active plans without internal notes", async () => {
    as(EMP);
    expect((await createPlan(send("POST", "/api/benefits/plans", planBody()), undefined)).status).toBe(403);
    as(HR);
    expect((await createPlan(send("POST", "/api/benefits/plans", planBody({ employeeMonthly: -1 })), undefined)).status).toBe(400);
    expect((await createPlan(send("POST", "/api/benefits/plans", planBody({ coverFrom: "2026-05-01", coverTo: "2026-04-30" })), undefined)).status).toBe(400);
    const plan = await newPlan({ name: "Mediclaim Gold" });
    expect((await createPlan(send("POST", "/api/benefits/plans", planBody({ name: "Mediclaim Gold" })), undefined)).status).toBe(409);
    const closed = await newPlan({ name: "Old plan" });
    as(HR);
    expect((await patchPlan(send("PATCH", `/api/benefits/plans/${closed.id}`, { coverTo: "2025-12-01" }), ctx(closed.id))).status).toBe(400);
    expect((await patchPlan(send("PATCH", `/api/benefits/plans/${closed.id}`, { isActive: false }), ctx(closed.id))).status).toBe(200);

    const hrView = await (await listPlans(send("GET", "/api/benefits/plans"), undefined)).json();
    expect(hrView.viewer.canManage).toBe(true);
    expect(hrView.plans.find((p: { id: string }) => p.id === plan.id)).toMatchObject({ notes: "HR only", employeeMonthly: 300, enrolments: { total: 0 } });
    as(EMP);
    const empView = await (await listPlans(send("GET", "/api/benefits/plans"), undefined)).json();
    expect(empView.viewer.canManage).toBe(false);
    const names = empView.plans.map((p: { name: string }) => p.name);
    expect(names).toContain("Mediclaim Gold");
    expect(names).not.toContain("Old plan");
    expect(empView.plans[0].notes).toBeUndefined();
    // Another company never sees or edits this company's plan.
    as(OTHER);
    expect((await (await listPlans(send("GET", "/api/benefits/plans"), undefined)).json()).plans).toHaveLength(0);
    expect((await patchPlan(send("PATCH", `/api/benefits/plans/${plan.id}`, { name: "Hijack" }), ctx(plan.id))).status).toBe(404);
  });

  it("runs self-enrolment -> approval -> ACTIVE with a premium snapshot and one live enrolment per plan", async () => {
    const plan = await newPlan({ maxDependants: 1 });
    const tooMany = await enrolAs(EMP, { planId: plan.id, startsOn: "2026-06-01", dependants: [{ name: "A", relation: "SPOUSE" }, { name: "B", relation: "CHILD" }] });
    expect(tooMany.status).toBe(400);
    expect((await enrolAs(EMP, { planId: plan.id, startsOn: "2025-12-31" })).status).toBe(400); // before the plan's cover
    const res = await enrolAs(EMP, { planId: plan.id, startsOn: "2026-06-01", dependants: [{ name: "Asha", relation: "SPOUSE", dateOfBirth: "1990-02-03" }] });
    expect(res.status).toBe(201);
    const { enrolment } = await res.json();
    expect(enrolment).toMatchObject({ status: "PENDING", employeeMonthly: 300, employerMonthly: 600, dependants: [{ name: "Asha", relation: "SPOUSE" }] });
    expect(enrolment.approvalRequestId).toBeTruthy();
    expect((await enrolAs(EMP, { planId: plan.id, startsOn: "2026-07-01" })).status).toBe(409);
    // The database itself allows one pending/active enrolment per plan and employee.
    await expect(shared.db.benefitEnrolment.create({ data: { companyId: "c", planId: plan.id, employeeId: "e-emp", startsOn: d("2026-08-01"), employeeMonthly: 1, employerMonthly: 1, requestedById: "u-emp" } })).rejects.toMatchObject({ code: "P2002" });

    // A later premium change does not touch the enrolment.
    as(HR);
    expect((await patchPlan(send("PATCH", `/api/benefits/plans/${plan.id}`, { employeeMonthly: 999 }), ctx(plan.id))).status).toBe(200);
    await expect(decide(EMP, enrolment.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await decide(HR, enrolment.approvalRequestId, "APPROVE");
    const active = await row(enrolment.id);
    expect(active.status).toBe("ACTIVE");
    expect(active.decidedAt).toBeTruthy();
    expect(Number(active.employeeMonthly)).toBe(300);
    expect(await shared.db.auditLog.count({ where: { entityId: enrolment.id, action: "BENEFIT_ENROLMENT_ACTIVATED" } })).toBe(1);
    expect((await enrolAs(EMP, { planId: plan.id, startsOn: "2026-09-01" })).status).toBe(409);

    as(EMP);
    const mine = await (await listEnrolments(send("GET", "/api/benefits/enrolments"), undefined)).json();
    expect(mine.enrolments.every((e: { employee: { id: string } }) => e.employee.id === "e-emp")).toBe(true);
    expect(mine.viewer.canEnrolOthers).toBe(false);
    const detail = await (await getEnrolment(send("GET", `/api/benefits/enrolments/${enrolment.id}`), ctx(enrolment.id))).json();
    expect(detail.approvals[0].status).toBe("APPROVED");
    as(EMP2);
    expect((await getEnrolment(send("GET", `/api/benefits/enrolments/${enrolment.id}`), ctx(enrolment.id))).status).toBe(404);
  });

  it("rejects and cancels pending enrolments", async () => {
    const plan = await newPlan();
    const first = (await (await enrolAs(EMP2, { planId: plan.id, startsOn: "2026-06-01" })).json()).enrolment;
    await expect(decide(HR, first.approvalRequestId, "REJECT")).rejects.toMatchObject({ status: 400 }); // a comment is required
    await decide(HR, first.approvalRequestId, "REJECT", "Not eligible yet");
    expect((await row(first.id)).status).toBe("REJECTED");

    const second = (await (await enrolAs(EMP2, { planId: plan.id, startsOn: "2026-06-01" })).json()).enrolment;
    as(EMP);
    expect((await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${second.id}`, { action: "cancel", reason: "x" }), ctx(second.id))).status).toBe(404);
    as(EMP2);
    const cancelled = await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${second.id}`, { action: "cancel", reason: "Changed my mind" }), ctx(second.id));
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).enrolment.status).toBe("CANCELLED");
    expect((await row(second.id)).decidedAt).toBeTruthy();
    expect((await shared.db.approvalRequest.findUniqueOrThrow({ where: { id: second.approvalRequestId } })).status).toBe("CANCELLED");
    expect((await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${second.id}`, { action: "cancel", reason: "Again" }), ctx(second.id))).status).toBe(409);
  });

  it("limits enrolling others to the enrol scope and the viewer's plants", async () => {
    const plan = await newPlan();
    expect((await enrolAs(EMP, { planId: plan.id, employeeId: "e-emp2", startsOn: "2026-06-01" })).status).toBe(403);
    // Plant-limited HR cannot see an employee of another plant.
    expect((await enrolAs(HR_PLANT, { planId: plan.id, employeeId: "e-emp2", startsOn: "2026-06-01" })).status).toBe(404);
    const ok = await enrolAs(HR_PLANT, { planId: plan.id, employeeId: "e-noone", startsOn: "2026-06-01" });
    expect(ok.status).toBe(201);
    const { enrolment } = await ok.json();
    expect(enrolment.requestedById).toBe("u-hrp");
    as(HR_PLANT);
    const listed = await (await listEnrolments(send("GET", `/api/benefits/enrolments?planId=${plan.id}`), undefined)).json();
    expect(listed.enrolments.map((e: { id: string }) => e.id)).toEqual([enrolment.id]);
    // Another company's admin cannot enrol into this plan.
    expect((await enrolAs(OTHER, { planId: plan.id, startsOn: "2026-06-01" })).status).toBe(404);
    // A plan closed to new enrolments.
    as(HR);
    expect((await patchPlan(send("PATCH", `/api/benefits/plans/${plan.id}`, { isActive: false }), ctx(plan.id))).status).toBe(200);
    expect((await enrolAs(EMP, { planId: plan.id, startsOn: "2026-06-01" })).status).toBe(409);
  });

  it("refuses enrolments, approvals and ends that reach a processed payroll month", async () => {
    const plan = await newPlan();
    await shared.db.payrollRun.create({ data: { id: "run-2026-03", companyId: "c", month: "2026-03", status: "COMPLETED" } });
    const refused = await enrolAs(EMP, { planId: plan.id, startsOn: "2026-03-10" });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/2026-03/);

    // Filed while open, then payroll ran before the approval.
    const pending = (await (await enrolAs(EMP, { planId: plan.id, startsOn: "2026-04-01" })).json()).enrolment;
    await shared.db.payrollRun.create({ data: { id: "run-2026-04", companyId: "c", month: "2026-04", status: "PROCESSING" } });
    await expect(decide(HR, pending.approvalRequestId, "APPROVE")).rejects.toMatchObject({ status: 409 });
    expect((await row(pending.id)).status).toBe("PENDING");
    await decide(HR, pending.approvalRequestId, "REJECT", "Payroll already ran; enrol from May");

    const may = (await (await enrolAs(EMP, { planId: plan.id, startsOn: "2026-05-01" })).json()).enrolment;
    await decide(HR, may.approvalRequestId, "APPROVE");
    as(EMP);
    expect((await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${may.id}`, { action: "end", endsOn: "2026-06-15", reason: "Left plan" }), ctx(may.id))).status).toBe(403);
    as(HR);
    expect((await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${may.id}`, { action: "end", endsOn: "2026-04-30", reason: "Before start" }), ctx(may.id))).status).toBe(400);
    await shared.db.payrollRun.create({ data: { id: "run-2026-05", companyId: "c", month: "2026-05", status: "LOCKED" } });
    expect((await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${may.id}`, { action: "end", endsOn: "2026-05-20", reason: "Inside closed May" }), ctx(may.id))).status).toBe(409);
    const ended = await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${may.id}`, { action: "end", endsOn: "2026-06-15", reason: "Moved to the new plan" }), ctx(may.id));
    expect(ended.status).toBe(200);
    expect((await ended.json()).enrolment).toMatchObject({ status: "ENDED", endsOn: "2026-06-15" });
    expect(await shared.db.auditLog.count({ where: { entityId: may.id, action: "BENEFIT_ENROLMENT_ENDED" } })).toBe(1);
    expect((await actOnEnrolment(send("PATCH", `/api/benefits/enrolments/${may.id}`, { action: "end", endsOn: "2026-06-10", reason: "Again" }), ctx(may.id))).status).toBe(409);
    // A new cover cannot overlap the ended one's remaining days.
    expect((await enrolAs(EMP, { planId: plan.id, startsOn: "2026-06-10" })).status).toBe(409);
    expect((await enrolAs(EMP, { planId: plan.id, startsOn: "2026-06-16" })).status).toBe(201);
    // Moving the cover start of a billed plan into a closed month is refused.
    as(HR);
    expect((await patchPlan(send("PATCH", `/api/benefits/plans/${plan.id}`, { coverFrom: "2026-02-01" }), ctx(plan.id))).status).toBe(200); // Jan-Feb open: no run
    expect((await patchPlan(send("PATCH", `/api/benefits/plans/${plan.id}`, { coverFrom: "2026-05-15" }), ctx(plan.id))).status).toBe(409);
    await shared.db.payrollRun.deleteMany({ where: { id: { in: ["run-2026-03", "run-2026-04", "run-2026-05"] } } });
  });

  it("deletes unused plans and deactivates plans with enrolments", async () => {
    const unused = await newPlan();
    as(EMP);
    expect((await deletePlan(send("DELETE", `/api/benefits/plans/${unused.id}`), ctx(unused.id))).status).toBe(403);
    as(HR);
    expect(await (await deletePlan(send("DELETE", `/api/benefits/plans/${unused.id}`), ctx(unused.id))).json()).toEqual({ deleted: true, deactivated: false });
    expect(await shared.db.benefitPlan.findUnique({ where: { id: unused.id } })).toBeNull();
    const used = await newPlan();
    await enrolAs(EMP, { planId: used.id, startsOn: "2026-06-01" });
    as(HR);
    expect(await (await deletePlan(send("DELETE", `/api/benefits/plans/${used.id}`), ctx(used.id))).json()).toEqual({ deleted: false, deactivated: true });
    expect((await shared.db.benefitPlan.findUniqueOrThrow({ where: { id: used.id } })).isActive).toBe(false);
  });

  it("prorates premiums by covered calendar days for the payroll engine", async () => {
    expect(coveredDays({ monthStart: d("2026-06-01"), monthEnd: d("2026-06-30") }, { startsOn: d("2026-06-11"), endsOn: null }, { coverFrom: d("2026-01-01"), coverTo: null })).toBe(20);
    expect(proratedPremium(300, 20, 30)).toBe(200);
    expect(proratedPremium(100, 10, 31)).toBe(32.26);
    expect(proratedPremium(100, 31, 31)).toBe(100);

    const company = "c3";
    await shared.db.company.create({ data: { id: company, name: "Third", code: "C3" } });
    await shared.db.employee.createMany({ data: ["p1", "p2", "p3"].map((id) => ({ id: `e3-${id}`, companyId: company, employeeCode: id.toUpperCase(), firstName: id, lastName: "X", email: `${id}@c3.test`, dateOfJoining: new Date("2019-01-01") })) });
    const plan = (id: string, over: Record<string, unknown> = {}) => shared.db.benefitPlan.create({ data: { id, companyId: company, name: id, kind: "GROUP_HEALTH", employeeMonthly: 310, employerMonthly: 620, coverFrom: d("2026-01-01"), ...over } });
    const health = await plan("plan-health-aaaa0001");
    const term = await plan("plan-term-bbbb0002", { kind: "GROUP_TERM", employeeMonthly: 31, employerMonthly: 0, coverTo: d("2026-07-20") });
    const optional = await plan("plan-noded-cccc0003", { deductViaPayroll: false });
    const enrolment = (employeeId: string, planId: string, status: string, startsOn: string, endsOn?: string, monthly = 310, employer = 620) => shared.db.benefitEnrolment.create({
      data: { companyId: company, planId, employeeId, status: status as never, startsOn: d(startsOn), endsOn: endsOn ? d(endsOn) : null, employeeMonthly: monthly, employerMonthly: employer, requestedById: "u-hr" },
    });
    const full = await enrolment("e3-p1", health.id, "ACTIVE", "2026-01-01");
    await enrolment("e3-p1", term.id, "ACTIVE", "2026-01-01", undefined, 31, 0); // cover ends 20 July
    await enrolment("e3-p1", optional.id, "ACTIVE", "2026-01-01"); // not deducted
    const half = await enrolment("e3-p2", health.id, "ENDED", "2026-06-01", "2026-07-10");
    await enrolment("e3-p3", health.id, "PENDING", "2026-07-01"); // not approved
    await enrolment("e3-p3", term.id, "REJECTED", "2026-07-01", undefined, 31, 0);
    await shared.db.employee.create({ data: { id: "e3-p4", companyId: company, employeeCode: "P4", firstName: "p4", lastName: "X", email: "p4@c3.test", dateOfJoining: new Date("2019-01-01"), dateOfLeaving: d("2026-07-15"), status: "EXITED" } });
    await enrolment("e3-p4", health.id, "ACTIVE", "2026-01-01"); // cover stops at the leaving date

    const july = await shared.db.$transaction((tx) => benefitDeductions(tx, company, d("2026-07-01"), new Date("2026-07-31T23:59:59.999Z")));
    expect(july.get("e3-p1")).toEqual([
      { code: benefitCode(health.id), name: "plan-health-aaaa0001", amount: 310, employerAmount: 620, enrolmentId: full.id },
      { code: benefitCode(term.id), name: "plan-term-bbbb0002", amount: 20, employerAmount: 0, enrolmentId: expect.any(String) },
    ]);
    expect(july.get("e3-p2")).toEqual([{ code: benefitCode(health.id), name: "plan-health-aaaa0001", amount: 100, employerAmount: 200, enrolmentId: half.id }]);
    expect(july.has("e3-p3")).toBe(false);
    expect(july.get("e3-p4")?.[0]).toMatchObject({ amount: 150, employerAmount: 300 });
    expect(benefitCode(health.id)).toBe("BEN_AAAA0001");
    expect(benefitCode(health.id)).not.toBe(benefitCode(term.id));

    const august = await shared.db.$transaction((tx) => benefitDeductions(tx, company, d("2026-08-01"), d("2026-08-31")));
    expect(august.get("e3-p1")?.map((l) => l.code)).toEqual([benefitCode(health.id)]);
    expect(august.has("e3-p2")).toBe(false);
    // Another company's enrolments never leak in.
    expect((await shared.db.$transaction((tx) => benefitDeductions(tx, "c2", d("2026-07-01"), d("2026-07-31")))).size).toBe(0);
  });
});
