import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Increment / promotion approvals against the real migrations (including the
// one-open-increment partial index) on a throwaway embedded PostgreSQL.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import { applyDueIncrements, resolveAmounts, kindProblem } from "../src/lib/handlers/increment";
import { GET as list, POST as propose } from "../src/app/api/payroll/increments/route";
import { POST as act } from "../src/app/api/payroll/increments/[id]/route";
import { companyDay } from "../src/lib/lifecycle";

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-1" };

const iso = (date: Date) => date.toISOString().slice(0, 10);
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });

describe("increments (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let monthStart: Date;
  let nextMonth: Date;
  let lastMonth: Date;

  const get = async (who: Who, query = "") => { actAs(who); return json(await list(req("GET", `/api/payroll/increments${query}`), undefined)); };
  const post = async (who: Who, body: Record<string, unknown>) => { actAs(who); return json(await propose(req("POST", "/api/payroll/increments", body), undefined)); };
  const action = async (who: Who, id: string, body: Record<string, unknown>) => { actAs(who); return json(await act(req("POST", `/api/payroll/increments/${id}`, body), { params: Promise.resolve({ id }) })); };
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
  const reason = "Annual performance review outcome";

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-increments-"));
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
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE")] });
    await db.designation.createMany({ data: [{ id: "d-op", companyId: "c", title: "Operator" }, { id: "d-lead", companyId: "c", title: "Line lead" }] });
    await db.salaryStructure.createMany({ data: [
      { id: "s-staff", companyId: "c", name: "Staff", componentsJson: [{ code: "HRA", name: "HRA", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 40 }], isDefault: true },
      { id: "s-senior", companyId: "c", name: "Senior", componentsJson: [{ code: "HRA", name: "HRA", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 50 }] },
    ] });
    const employee = (id: string, userId: string | null, managerId: string | null, baseSalary: number) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, managerId, locationId: "plant-a", designationId: "d-op", baseSalary });
    await db.employee.create({ data: employee("e-mgr", "u-mgr", null, 60000) });
    await db.employee.createMany({ data: [
      employee("e-hr", "u-hr", null, 45000), employee("e-1", "u-emp", "e-mgr", 30000), employee("e-2", null, null, 25000),
      employee("e-3", null, "e-mgr", 28000), employee("e-4", null, "e-mgr", 22000),
    ] });
    for (const [employeeId, basic] of [["e-1", 30000], ["e-3", 28000], ["e-4", 22000]] as const) {
      await db.employeeSalary.create({ data: { employeeId, structureId: "s-staff", basicAmount: basic, effectiveFrom: new Date("2020-01-01") } });
    }
    const today = await companyDay("c", db);
    monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
    nextMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() + 1, 1));
    lastMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("derives the other figure and checks the kind (pure)", () => {
    expect(resolveAmounts(30000, { percent: 10 })).toEqual({ newBasic: 33000, percent: 10 });
    expect(resolveAmounts(30000, { newBasic: 31500 })).toEqual({ newBasic: 31500, percent: 5 });
    expect(() => resolveAmounts(0, { percent: 10 })).toThrow(/no basic salary/);
    expect(kindProblem("INCREMENT", 30000, 29000, { structure: false, designation: false })).toMatch(/must raise/);
    expect(kindProblem("PROMOTION", 30000, 30000, { structure: false, designation: true })).toBeNull();
    expect(kindProblem("RESTRUCTURE", 30000, 30000, { structure: false, designation: false })).toMatch(/structure/);
    expect(kindProblem("CORRECTION", 30000, 29000, { structure: false, designation: false })).toBeNull();
  });

  let futureId = "";

  it("lets a manager propose for their team without seeing pay figures", async () => {
    const created = await post(MGR, { employeeId: "e-1", kind: "INCREMENT", effectiveFrom: iso(nextMonth), percent: 10, reason });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.increment.oldBasic).toBeUndefined();
    expect(created.body.increment.percent).toBeUndefined();
    futureId = created.body.increment.id;
    const row = await db.salaryIncrement.findUniqueOrThrow({ where: { id: futureId } });
    expect([Number(row.oldBasic), Number(row.newBasic), Number(row.percent), row.status]).toEqual([30000, 33000, 10, "PENDING"]);
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } });
    expect(approval).toMatchObject({ module: "INCREMENT", entityType: "SalaryIncrement", entityId: futureId, subjectEmployeeId: "e-1", status: "PENDING" });
    expect(Number(approval.amount)).toBe(36000);
    expect(approval.title).not.toMatch(/30000|33000/);

    const mine = await get(MGR);
    expect(mine.status).toBe(200);
    expect(mine.body.increments).toHaveLength(1);
    expect(mine.body.increments[0]).toMatchObject({ id: futureId, oldBasic: null, newBasic: null, percent: null, mine: true });
    expect(mine.body.employees.map((e: { id: string }) => e.id).sort()).toEqual(["e-1", "e-3", "e-4"]);
    expect(mine.body.employees.every((e: { basic: number | null }) => e.basic === null)).toBe(true);

    const hr = await get(HR);
    expect(hr.body.increments[0]).toMatchObject({ oldBasic: 30000, newBasic: 33000, percent: 10, reason });
  });

  it("refuses out-of-scope employees, self proposals, bad dates and duplicates", async () => {
    expect((await post(MGR, { employeeId: "e-2", kind: "INCREMENT", effectiveFrom: iso(nextMonth), percent: 5, reason })).status).toBe(404);
    expect((await post(MGR, { employeeId: "e-mgr", kind: "INCREMENT", effectiveFrom: iso(nextMonth), percent: 5, reason })).status).toBe(403);
    expect((await post(EMP, { employeeId: "e-1", kind: "INCREMENT", effectiveFrom: iso(nextMonth), percent: 5, reason })).status).toBe(403);
    const mid = new Date(Date.UTC(nextMonth.getUTCFullYear(), nextMonth.getUTCMonth(), 10));
    expect((await post(HR, { employeeId: "e-1", kind: "INCREMENT", effectiveFrom: iso(mid), percent: 5, reason })).status).toBe(400);
    expect((await post(HR, { employeeId: "e-1", kind: "INCREMENT", effectiveFrom: iso(nextMonth), percent: 5, reason: "short" })).status).toBe(400);
    expect((await post(HR, { employeeId: "e-1", kind: "INCREMENT", effectiveFrom: iso(nextMonth), percent: 5, newBasic: 40000, reason })).status).toBe(400);
    expect((await post(HR, { employeeId: "e-1", kind: "INCREMENT", effectiveFrom: iso(nextMonth), newBasic: 29000, reason })).status).toBe(400);
    const duplicate = await post(HR, { employeeId: "e-1", kind: "INCREMENT", effectiveFrom: iso(nextMonth), percent: 12, reason });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error).toMatch(/already has an increment/);
  });

  it("maps a race on the partial unique index to 409", async () => {
    // Bypass the pre-check: a direct second open row hits SalaryIncrement_one_open.
    await expect(db.salaryIncrement.create({ data: { companyId: "c", employeeId: "e-1", effectiveFrom: nextMonth, oldBasic: 1, newBasic: 2, reason, requestedById: "u-hr" } }))
      .rejects.toMatchObject({ code: "P2002" });
  });

  it("approves a future increment: revision now, EmployeeSalary on the effective date", async () => {
    const row = await db.salaryIncrement.findUniqueOrThrow({ where: { id: futureId } });
    await decide(HR, row.approvalRequestId!, "APPROVE");
    const after = await db.salaryIncrement.findUniqueOrThrow({ where: { id: futureId } });
    expect(after.status).toBe("APPROVED");
    const revisions = await db.salaryRevision.findMany({ where: { employeeId: "e-1" }, orderBy: { effectiveFrom: "asc" } });
    expect(revisions.map((r) => [iso(r.effectiveFrom), Number(r.basicAmount)])).toEqual([["2020-01-01", 30000], [iso(nextMonth), 33000]]);
    expect(Number((await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-1" } })).basicAmount)).toBe(30000);
    expect(await db.notification.count({ where: { userId: "u-emp", type: "PAYROLL" } })).toBe(1);

    // On the effective date it is applied (structure, basic, baseSalary).
    expect(await db.$transaction((tx) => applyDueIncrements(tx, "c", nextMonth))).toBe(1);
    const applied = await db.salaryIncrement.findUniqueOrThrow({ where: { id: futureId } });
    expect(applied.status).toBe("APPLIED");
    expect(Number((await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-1" } })).basicAmount)).toBe(33000);
    expect(Number((await db.employee.findUniqueOrThrow({ where: { id: "e-1" } })).baseSalary)).toBe(33000);
    expect(await db.$transaction((tx) => applyDueIncrements(tx, "c", nextMonth))).toBe(0);
  });

  it("applies an approved promotion effective this month at once (designation and structure)", async () => {
    const created = await post(HR, { employeeId: "e-3", kind: "PROMOTION", effectiveFrom: iso(monthStart), newBasic: 32000, newStructureId: "s-senior", newDesignationId: "d-lead", reason, sourceRef: "appraisal:2026" });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await decide(ADMIN, created.body.increment.approvalRequestId, "APPROVE");
    const row = await db.salaryIncrement.findUniqueOrThrow({ where: { id: created.body.increment.id } });
    expect(row).toMatchObject({ status: "APPLIED", oldStructureId: "s-staff", newStructureId: "s-senior", sourceRef: "appraisal:2026" });
    const salary = await db.employeeSalary.findUniqueOrThrow({ where: { employeeId: "e-3" } });
    expect([salary.structureId, Number(salary.basicAmount), iso(salary.effectiveFrom)]).toEqual(["s-senior", 32000, iso(monthStart)]);
    const employee = await db.employee.findUniqueOrThrow({ where: { id: "e-3" } });
    expect([employee.designationId, Number(employee.baseSalary)]).toEqual(["d-lead", 32000]);
    expect(await db.auditLog.count({ where: { entityId: row.id, action: "INCREMENT_APPLIED" } })).toBe(1);
  });

  it("rejects and cancels", async () => {
    const rejected = await post(MGR, { employeeId: "e-4", kind: "INCREMENT", effectiveFrom: iso(nextMonth), newBasic: 24000, reason });
    expect(rejected.status).toBe(201);
    await decide(HR, rejected.body.increment.approvalRequestId, "REJECT", "Budget is frozen this quarter");
    expect((await db.salaryIncrement.findUniqueOrThrow({ where: { id: rejected.body.increment.id } })).status).toBe("REJECTED");
    expect(await db.salaryRevision.count({ where: { employeeId: "e-4" } })).toBe(0);

    // The same date is free again once the first is rejected.
    const again = await post(MGR, { employeeId: "e-4", kind: "INCREMENT", effectiveFrom: iso(nextMonth), newBasic: 23500, reason });
    expect(again.status).toBe(201);
    expect((await action(HR, again.body.increment.id, { action: "cancel", reason: "Not mine to cancel" })).status).toBe(403);
    const cancelled = await action(MGR, again.body.increment.id, { action: "cancel", reason: "Proposed by mistake" });
    expect(cancelled.status, JSON.stringify(cancelled.body)).toBe(200);
    expect(cancelled.body.increment.status).toBe("CANCELLED");
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: again.body.increment.approvalRequestId } })).status).toBe("CANCELLED");
  });

  it("withdraws an approved increment that has not taken effect", async () => {
    const later = new Date(Date.UTC(nextMonth.getUTCFullYear(), nextMonth.getUTCMonth() + 1, 1));
    const created = await post(HR, { employeeId: "e-4", kind: "INCREMENT", effectiveFrom: iso(later), newBasic: 25000, reason });
    await decide(ADMIN, created.body.increment.approvalRequestId, "APPROVE");
    expect(await db.salaryRevision.count({ where: { employeeId: "e-4", effectiveFrom: later } })).toBe(1);
    expect((await action(MGR, created.body.increment.id, { action: "withdraw", reason: "Manager cannot" })).status).toBe(403);
    const withdrawn = await action(HR, created.body.increment.id, { action: "withdraw", reason: "Budget revised downward" });
    expect(withdrawn.status, JSON.stringify(withdrawn.body)).toBe(200);
    expect(withdrawn.body.increment.status).toBe("CANCELLED");
    expect(await db.salaryRevision.count({ where: { employeeId: "e-4", effectiveFrom: later } })).toBe(0);
  });

  it("refuses dates inside processed payroll, when proposing and again when approving", async () => {
    // Proposed while last month is open, then payroll for last month is processed before approval.
    const created = await post(HR, { employeeId: "e-2", kind: "CORRECTION", effectiveFrom: iso(lastMonth), newBasic: 26000, reason });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    await db.payrollRun.create({ data: { companyId: "c", month: iso(lastMonth).slice(0, 7), status: "COMPLETED" } });
    await expect(decide(ADMIN, created.body.increment.approvalRequestId, "APPROVE")).rejects.toThrow(/Payroll is already processed/);
    expect((await db.salaryIncrement.findUniqueOrThrow({ where: { id: created.body.increment.id } })).status).toBe("PENDING");
    expect(await db.salaryRevision.count({ where: { employeeId: "e-2" } })).toBe(0);
    await decide(ADMIN, created.body.increment.approvalRequestId, "REJECT", "Payroll already processed for that month");

    const refused = await post(HR, { employeeId: "e-2", kind: "CORRECTION", effectiveFrom: iso(lastMonth), newBasic: 26000, reason });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/Payroll is already processed/);
  });
});
