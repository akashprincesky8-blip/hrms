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
 * In-service leave encashment against a real embedded PostgreSQL: request
 * (own and by HR), policy limits, approval through the engine (balance moves
 * pending -> used), rejection and cancellation (days released), scoping.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { decideApproval, type ApprovalSession } from "../src/lib/approvals";
import "../src/lib/handlers/leave-encashment";
import { GET as list, POST as request, PATCH as cancel } from "../src/app/api/leave/encashments/route";
import { getCompanySettings } from "../src/lib/attendance";
import { dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const PEER: Who = { sub: "u-peer", role: "EMPLOYEE", employeeId: "e-peer" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const sessionOf = (who: Who): ApprovalSession => ({ sub: who.sub, role: who.role as ApprovalSession["role"], companyId: who.companyId ?? "c", employeeId: who.employeeId });
const decide = (who: Who, requestId: string, decision: "APPROVE" | "REJECT", comment?: string) =>
  shared.db.$transaction((tx) => decideApproval(tx, { requestId, session: sessionOf(who), decision, comment }));
const post = (body: unknown) => request(send("POST", "/api/leave/encashments", body), undefined);
const get = async (query = "") => list(send("GET", `/api/leave/encashments${query}`), undefined);

describe("in-service leave encashment", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let year = 0;

  const balance = (employeeId: string, leaveTypeId = "lt-el") =>
    shared.db.leaveBalance.findUniqueOrThrow({ where: { employeeId_leaveTypeId_year: { employeeId, leaveTypeId, year } } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-encashment-test-"));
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
    // Policy: basic + DA over 26 working days, at most 8 days a year, keep 2 days.
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: { workingDaysPerMonth: 26, encashment: { maxDaysPerYear: 8, minBalanceAfter: 2 } } } });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-emp", "EMPLOYEE"), user("u-peer", "EMPLOYEE"), user("u2-admin", "ADMIN", "c2")] });
    const employee = (id: string, userId: string | null, extra: Record<string, unknown> = {}, companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, baseSalary: 20000, ...extra });
    await db.employee.createMany({ data: [
      employee("e-admin", "u-admin"), employee("e-hr", "u-hr"), employee("e-emp", "u-emp"), employee("e-peer", "u-peer"),
      employee("e-left", null, { status: "EXITED", dateOfLeaving: new Date("2024-01-31") }), employee("e2-x", null, {}, "c2"),
    ] });
    const structure = await db.salaryStructure.create({ data: { companyId: "c", name: "Staff", componentsJson: [{ code: "DA", name: "Dearness allowance", type: "EARNING", calcType: "PERCENT_OF_BASIC", value: 10 }, { code: "HRA", name: "House rent", type: "EARNING", calcType: "FIXED", value: 4000 }] } });
    await db.employeeSalary.create({ data: { employeeId: "e-emp", structureId: structure.id, basicAmount: 26000, effectiveFrom: new Date("2019-01-01") } });
    await db.leaveType.createMany({ data: [
      { id: "lt-el", companyId: "c", name: "Earned Leave", code: "EL", annualQuota: 15, isEncashable: true },
      { id: "lt-cl", companyId: "c", name: "Casual Leave", code: "CL", annualQuota: 12 },
    ] });
    year = dateOnlyInTimeZone(new Date(), (await getCompanySettings("c")).timezone).getUTCFullYear();
  }, 180_000);

  beforeEach(() => as(EMP));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("shows the employee their encashable balance and day rate", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ canRequest: true, canManage: false, rows: [] });
    expect(body.subject.rate.ratePerDay).toBe(1100); // (26000 + 10% DA) / 26
    expect(body.subject.balances).toEqual([expect.objectContaining({ leaveType: expect.objectContaining({ code: "EL" }), available: 15, projected: true })]);
    // Another employee's balance needs the manage permission.
    expect((await get("?employee=E-PEER")).status).toBe(403);
  });

  it("requests, reserves the days, and debits the balance on approval", async () => {
    const res = await post({ leaveTypeId: "lt-el", days: 5, reason: "School fees" });
    expect(res.status, await res.clone().text()).toBe(201);
    const { encashment } = await res.json();
    expect(encashment).toMatchObject({ context: "IN_SERVICE", status: "PENDING", requestedById: "u-emp", employeeId: "e-emp" });
    expect(Number(encashment.amount)).toBe(5500);
    expect(Number(encashment.ratePerDay)).toBe(1100);
    expect(encashment.basisJson).toMatchObject({ basis: "BASIC_DA", wage: 28600, divisor: 26, leaveYear: year, balanceBefore: 15, wageSource: "EMPLOYEE_SALARY" });
    expect(encashment.basisJson.payMonth).toMatch(/^\d{4}-\d{2}$/);
    expect(await balance("e-emp")).toMatchObject({ pending: expect.anything() });
    expect(Number((await balance("e-emp")).pending)).toBe(5);
    const approval = await shared.db.approvalRequest.findUniqueOrThrow({ where: { id: encashment.approvalRequestId } });
    expect(approval).toMatchObject({ module: "LEAVE_ENCASHMENT", entityType: "LeaveEncashment", entityId: encashment.id, status: "PENDING" });
    expect(approval.title).not.toMatch(/5500|1100/); // no amounts in the inbox

    // The employee cannot approve their own encashment.
    await expect(decide(EMP, approval.id, "APPROVE")).rejects.toMatchObject({ status: 403 });
    await decide(HR, approval.id, "APPROVE");
    expect((await shared.db.leaveEncashment.findUniqueOrThrow({ where: { id: encashment.id } })).status).toBe("APPROVED");
    const b = await balance("e-emp");
    expect([Number(b.used), Number(b.pending)]).toEqual([5, 0]);
  });

  it("enforces the encashable type, balance, yearly cap and minimum balance", async () => {
    expect((await post({ leaveTypeId: "lt-cl", days: 1 })).status).toBe(409);
    expect((await post({ leaveTypeId: "lt-el", days: 0.3 })).status).toBe(400); // half days only
    const cap = await post({ leaveTypeId: "lt-el", days: 4 }); // 5 already this year, cap 8
    expect(cap.status).toBe(409);
    expect((await cap.json()).error).toMatch(/limited to 8/);
    // Balance 10 left with 2 to keep: at most 8 by balance, 3 by the cap.
    expect((await post({ leaveTypeId: "lt-el", days: 3 })).status).toBe(201);
    expect(Number((await balance("e-emp")).pending)).toBe(3);
  });

  it("releases reserved days when the requester cancels", async () => {
    const row = await shared.db.leaveEncashment.findFirstOrThrow({ where: { employeeId: "e-emp", status: "PENDING" } });
    as(PEER);
    expect((await cancel(send("PATCH", "/api/leave/encashments", { id: row.id, action: "cancel", reason: "Not mine" }), undefined)).status).toBe(404);
    as(EMP);
    const res = await cancel(send("PATCH", "/api/leave/encashments", { id: row.id, action: "cancel", reason: "Changed my mind" }), undefined);
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await shared.db.leaveEncashment.findUniqueOrThrow({ where: { id: row.id } })).status).toBe("CANCELLED");
    expect(Number((await balance("e-emp")).pending)).toBe(0);
    expect((await shared.db.approvalRequest.findUniqueOrThrow({ where: { id: row.approvalRequestId! } })).status).toBe("CANCELLED");
  });

  it("lets HR prepare one for an employee, and releases the days on rejection", async () => {
    as(PEER);
    expect((await post({ employeeCode: "E-EMP", leaveTypeId: "lt-el", days: 1 })).status).toBe(403);
    as(HR);
    const res = await post({ employeeCode: "E-PEER", leaveTypeId: "lt-el", days: 2 });
    expect(res.status, await res.clone().text()).toBe(201);
    const { encashment } = await res.json();
    expect(encashment).toMatchObject({ employeeId: "e-peer", requestedById: "u-hr" });
    expect(Number(encashment.amount)).toBe(1538.46); // baseSalary 20000, no DA: 769.23 x 2
    expect(Number((await balance("e-peer")).pending)).toBe(2);
    const preview = await (await get("?employee=E-PEER")).json();
    expect(preview.subject).toMatchObject({ employeeCode: "E-PEER", rate: { ratePerDay: 769.23 } });
    expect(preview.subject.balances[0].available).toBe(13);
    expect(preview.rows.map((r: { employeeId: string }) => r.employeeId)).toEqual(expect.arrayContaining(["e-emp", "e-peer"]));

    await expect(decide(ADMIN, encashment.approvalRequestId, "REJECT")).rejects.toMatchObject({ status: 400 }); // a reason is required
    await decide(ADMIN, encashment.approvalRequestId, "REJECT", "Budget freeze");
    expect((await shared.db.leaveEncashment.findUniqueOrThrow({ where: { id: encashment.id } })).status).toBe("REJECTED");
    const b = await balance("e-peer");
    expect([Number(b.used), Number(b.pending)]).toEqual([0, 0]);
  });

  it("keeps the employee to their own rows and refuses exited or foreign employees", async () => {
    as(PEER);
    const mine = await (await get()).json();
    expect(mine.rows.every((r: { employeeId: string }) => r.employeeId === "e-peer")).toBe(true);
    as(HR);
    expect((await post({ employeeCode: "E-LEFT", leaveTypeId: "lt-el", days: 1 })).status).toBe(409);
    expect((await post({ employeeCode: "E2-X", leaveTypeId: "lt-el", days: 1 })).status).toBe(404);
    as({ sub: "u2-admin", role: "ADMIN", companyId: "c2" });
    expect((await (await get()).json()).rows).toHaveLength(0);
  });
});
