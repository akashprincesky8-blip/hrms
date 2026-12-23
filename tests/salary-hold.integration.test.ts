import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Salary hold and release approvals against the real migrations (including
// the one-live-hold partial index) on a throwaway embedded PostgreSQL.
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import { attachHoldsToRun, heldPayslipIds } from "../src/lib/salary-hold";
import { GET as list, POST as requestHold } from "../src/app/api/payroll/holds/route";
import { POST as act } from "../src/app/api/payroll/holds/[id]/route";
import { companyDay } from "../src/lib/lifecycle";

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_B: Who = { sub: "u-hrb", role: "HR" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };

const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const json = async (response: Response) => ({ status: response.status, body: await response.json() });
const reason = "Absent without notice since the 3rd";

describe("salary hold and release (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let month: string;
  let lastMonth: string;
  let todayIso: string;

  const get = async (who: Who, query = "") => { actAs(who); return json(await list(req("GET", `/api/payroll/holds${query}`), undefined)); };
  const post = async (who: Who, body: Record<string, unknown>) => { actAs(who); return json(await requestHold(req("POST", "/api/payroll/holds", body), undefined)); };
  const action = async (who: Who, id: string, body: Record<string, unknown>) => { actAs(who); return json(await act(req("POST", `/api/payroll/holds/${id}`, body), { params: Promise.resolve({ id }) })); };
  const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
    db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
  const slip = (id: string, payrollRunId: string, employeeId: string) => db.payslip.create({ data: { id, payrollRunId, employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 30000, totalDeductions: 2000, netPay: 28000, componentsJson: {} } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-salary-hold-"));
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
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrb", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE")] });
    await db.userPlantAccess.create({ data: { userId: "u-hrb", locationId: "plant-b" } });
    const employee = (id: string, userId: string | null, managerId: string | null = null) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, managerId, locationId: "plant-a", baseSalary: 30000 });
    await db.employee.create({ data: employee("e-mgr", "u-mgr") });
    await db.employee.createMany({ data: [employee("e-hr", "u-hr"), employee("e-1", "u-emp", "e-mgr"), employee("e-2", null, "e-mgr"), employee("e-3", null)] });
    const today = await companyDay("c", db);
    todayIso = today.toISOString().slice(0, 10);
    month = todayIso.slice(0, 7);
    lastMonth = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  let holdId = "";

  it("requests a hold through approval and refuses duplicates, managers and other plants", async () => {
    const created = await post(HR, { employeeId: "e-1", month, reason });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    holdId = created.body.hold.id;
    expect(created.body.hold).toMatchObject({ status: "PENDING", month, employeeId: "e-1" });
    const approval = await db.approvalRequest.findUniqueOrThrow({ where: { id: created.body.hold.holdApprovalId } });
    expect(approval).toMatchObject({ module: "SALARY_HOLD", entityType: "SalaryHold", entityId: holdId, subjectEmployeeId: "e-1" });

    const duplicate = await post(HR, { employeeId: "e-1", month, reason });
    expect(duplicate.status).toBe(409);
    expect((await post(MGR, { employeeId: "e-2", month, reason })).status).toBe(403);
    expect((await get(MGR)).status).toBe(403);
    expect((await post(HR_B, { employeeId: "e-2", month, reason })).status).toBe(404);
    expect((await post(HR, { employeeId: "e-hr", month, reason })).status).toBe(403);
    expect((await post(HR, { employeeId: "e-2", month, reason: "too short" })).status).toBe(400);
    expect((await post(HR, { employeeId: "e-2", month: "2019-12", reason })).status).toBe(400);
    // Plant-limited HR does not see plant A holds.
    expect((await get(HR_B)).body.holds).toHaveLength(0);
  });

  it("a pending hold already keeps the payslip out of the bank batch; approval makes it HELD", async () => {
    const run = await db.payrollRun.create({ data: { id: "run-now", companyId: "c", month, status: "DRAFT" } });
    await slip("slip-1", run.id, "e-1");
    await slip("slip-2", run.id, "e-2");
    expect(await db.$transaction((tx) => attachHoldsToRun(tx, "c", month, [{ id: "slip-1", employeeId: "e-1" }, { id: "slip-2", employeeId: "e-2" }]))).toBe(1);
    expect((await db.salaryHold.findUniqueOrThrow({ where: { id: holdId } })).payslipId).toBe("slip-1");
    expect(await db.$transaction((tx) => heldPayslipIds(tx, run.id))).toEqual(["slip-1"]);

    const hold = await db.salaryHold.findUniqueOrThrow({ where: { id: holdId } });
    await decide(ADMIN, hold.holdApprovalId!, "APPROVE");
    expect((await db.salaryHold.findUniqueOrThrow({ where: { id: holdId } })).status).toBe("HELD");
    expect(await db.$transaction((tx) => heldPayslipIds(tx, run.id))).toEqual(["slip-1"]);
    const listed = await get(HR, `?month=${month}`);
    expect(listed.body.holds[0]).toMatchObject({ id: holdId, status: "HELD", netPay: 28000, payrollStatus: "DRAFT" });
  });

  it("release: rejected goes back to HELD, approved releases and notifies the employee", async () => {
    expect((await action(HR, holdId, { action: "paid", paymentRef: "NEFT-1", paidOn: todayIso })).status).toBe(409);
    const first = await action(HR, holdId, { action: "release", reason: "Employee reported back with documents" });
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    expect(first.body.hold.status).toBe("RELEASE_PENDING");
    expect((await action(HR, holdId, { action: "release", reason: "Employee reported back with documents" })).status).toBe(409);
    await decide(ADMIN, first.body.hold.releaseApprovalId, "REJECT", "Documents are not verified yet");
    expect((await db.salaryHold.findUniqueOrThrow({ where: { id: holdId } })).status).toBe("HELD");

    const second = await action(HR, holdId, { action: "release", reason: "Documents verified by plant HR" });
    expect(second.status).toBe(200);
    await decide(ADMIN, second.body.hold.releaseApprovalId, "APPROVE");
    const released = await db.salaryHold.findUniqueOrThrow({ where: { id: holdId } });
    expect(released).toMatchObject({ status: "RELEASED", releasedById: "u-admin", releaseReason: "Documents verified by plant HR" });
    expect(released.releasedAt).toBeInstanceOf(Date);
    expect(await db.$transaction((tx) => heldPayslipIds(tx, "run-now"))).toEqual([]);
    expect(await db.notification.count({ where: { userId: "u-emp", type: "PAYROLL" } })).toBe(1);

    const paid = await action(HR, holdId, { action: "paid", paymentRef: "NEFT-778", paidOn: todayIso });
    expect(paid.status, JSON.stringify(paid.body)).toBe(200);
    expect(paid.body.hold).toMatchObject({ paymentRef: "NEFT-778" });
    expect((await action(HR, holdId, { action: "paid", paymentRef: "NEFT-779", paidOn: todayIso })).status).toBe(409);
  });

  it("a rejected hold frees the month; a pending one can be cancelled by its requester", async () => {
    const created = await post(HR, { employeeId: "e-2", month, reason });
    expect(created.status).toBe(201);
    // Requested after payroll was processed: it links itself to the existing payslip.
    expect(created.body.hold.payslipId).toBe("slip-2");
    await decide(ADMIN, created.body.hold.holdApprovalId, "REJECT", "Not a reason to hold salary");
    expect((await db.salaryHold.findUniqueOrThrow({ where: { id: created.body.hold.id } })).status).toBe("REJECTED");
    expect(await db.$transaction((tx) => heldPayslipIds(tx, "run-now"))).toEqual([]);

    const again = await post(HR, { employeeId: "e-2", month, reason });
    expect(again.status).toBe(201);
    expect((await action(HR, again.body.hold.id, { action: "cancel", reason: "Raised by mistake" })).status).toBe(200);
    expect((await db.salaryHold.findUniqueOrThrow({ where: { id: again.body.hold.id } })).status).toBe("CANCELLED");
    expect((await action(HR, again.body.hold.id, { action: "cancel", reason: "Raised by mistake" })).status).toBe(409);
  });

  it("refuses a month whose salaries are already paid", async () => {
    await db.payrollRun.create({ data: { companyId: "c", month: lastMonth, status: "LOCKED", paidAt: new Date(), paymentReference: "BATCH-1" } });
    const refused = await post(HR, { employeeId: "e-3", month: lastMonth, reason });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/already paid/);
    // Paid while a hold waited: approving is refused.
    const created = await post(HR, { employeeId: "e-3", month, reason });
    expect(created.status).toBe(201);
    await db.payrollRun.update({ where: { id: "run-now" }, data: { paidAt: new Date(), paymentReference: "BATCH-2" } });
    await expect(decide(ADMIN, created.body.hold.holdApprovalId, "APPROVE")).rejects.toThrow(/were paid while this hold waited/);
    expect((await db.salaryHold.findUniqueOrThrow({ where: { id: created.body.hold.id } })).status).toBe("PENDING");
  });
});
