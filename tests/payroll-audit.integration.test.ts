import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "hr1", employeeId: null as string | null }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
  getPunchSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 }),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as runPayroll, PATCH as decidePayroll } from "../src/app/api/payroll/run/route";
import { GET as listPayslips } from "../src/app/api/payroll/payslips/route";
import { GET as tallyPayroll } from "../src/app/api/tally/payroll/route";
import { GET as listCompensation } from "../src/app/api/compensation/route";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);
const as = (role: string, sub: string, employeeId: string | null = null) => { shared.role = role; shared.sub = sub; shared.employeeId = employeeId; };

type Slip = { employeeId: string; componentsJson: { lines: { code: string; amount: number }[]; warnings?: string[]; statutory?: Record<string, unknown>; inputs?: unknown } };

/** PRESENT 8-hour days, Monday to Saturday (Sunday is the default weekly off). */
function workedDays(employeeId: string, month: string) {
  const [y, m] = month.split("-").map(Number);
  const rows = [];
  for (let day = 1; day <= new Date(Date.UTC(y, m, 0)).getUTCDate(); day++) {
    const date = new Date(Date.UTC(y, m - 1, day));
    if (date.getUTCDay() === 0) continue;
    rows.push({ companyId: "c", employeeId, date, status: "PRESENT" as const, workedMinutes: 480,
      checkInAt: new Date(date.getTime() + 3.5 * 3600_000), checkOutAt: new Date(date.getTime() + 11.5 * 3600_000) });
  }
  return rows;
}

// Run-level audit fixes: PT by plant state (M7), PF membership flags (M17),
// deduction limit (M11), ESI continuation under settings rates (L3), month
// sequence (L2), payment lock (M16), plant scope and permissions (security
// M1/M2) and the slimmer payslip list (D6).
describe("payroll run audit fixes", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  let aprilRun = "";

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-payroll-audit-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "Location" (id,"companyId",name,state) VALUES ('l1','c','Pune','MH'), ('l2','c','Mysuru','KA');
      INSERT INTO "User" (id,email,"passwordHash",role,"companyId","updatedAt") VALUES ('hrp','hrp@example.test','x','HR','c',now());
      INSERT INTO "UserPlantAccess" (id,"userId","locationId") VALUES ('upa','hrp','l1');
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","dateOfBirth","baseSalary",status,"locationId","epsEligible","updatedAt") VALUES
        ('a','c','A','Ajay','One','a@example.test','2020-01-01','1990-01-01',20000,'ACTIVE','l1',false,now()),
        ('b','c','B','Bina','Two','b@example.test','2020-01-01','1990-01-01',10000,'ACTIVE','l2',true,now()),
        ('n','c','N','Nila','Three','n@example.test','2020-01-01','1990-01-01',14000,'ACTIVE',NULL,true,now());`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    const db = shared.db;
    for (const month of ["2025-04", "2025-06"]) for (const id of ["a", "b", "n"]) await db.attendanceRecord.createMany({ data: workedDays(id, month) });
    // B owes two April instalments: 3,000 fits under the 50% limit, 1,000 more does not.
    await db.salaryAdvance.create({ data: { id: "adv", employeeId: "b", reason: "Test", amount: 4000, status: "APPROVED", paidAt: new Date("2025-03-20") } });
    await db.advanceDue.createMany({ data: [
      { id: "due1", advanceId: "adv", employeeId: "b", date: new Date("2025-04-01"), amount: 3000 },
      { id: "due2", advanceId: "adv", employeeId: "b", date: new Date("2025-04-02"), amount: 1000 },
    ] });
  }, 240_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  const slips = async (runId: string) => Object.fromEntries((await shared.db.payslip.findMany({ where: { payrollRunId: runId } })).map((s) => [s.employeeId, s as unknown as Slip]));
  const amount = (slip: Slip, code: string) => slip.componentsJson.lines.find((l) => l.code === code)?.amount;

  it("refuses plant-restricted users and users without payroll.run on whole-company operations", async () => {
    as("HR", "hrp");
    const restricted = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-04" }));
    expect(restricted.status).toBe(403);
    expect((await restricted.json()).error).toMatch(/whole company/);
    expect((await call(tallyPayroll, send("GET", "/api/tally/payroll?month=2025-04"))).status).toBe(403);
    await shared.db.rolePermission.create({ data: { companyId: "c", role: "HR", permission: "payroll.run", scope: "NONE" } });
    as("HR", "hr1");
    expect((await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-04" }))).status).toBe(403);
    await shared.db.rolePermission.deleteMany({ where: { companyId: "c", permission: "payroll.run" } });
    expect(await shared.db.payrollRun.count()).toBe(0);
  });

  it("applies PT by plant state, PF flags and the deduction limit", async () => {
    as("HR", "hr1");
    const response = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-04" }));
    expect(response.status, await response.clone().text()).toBe(200);
    aprilRun = (await response.json()).run.id;
    const { a, b, n } = await slips(aprilRun);
    // A: plant in MH without a published PT rule -> no PT, warning; not EPS-eligible -> EPS wages 0.
    expect(amount(a, "PT")).toBeUndefined();
    expect(a.componentsJson.warnings).toContainEqual(expect.stringMatching(/Professional tax not applied: no published PT rule for MH/));
    expect(a.componentsJson.statutory).toMatchObject({ epsWages: 0, pfEmployee: 1800 });
    expect(amount(a, "PF")).toBe(1800);
    // N: no plant -> the settings slabs (14,000 -> 150), with a warning.
    expect(amount(n, "PT")).toBe(150);
    expect(n.componentsJson.warnings).toContainEqual(expect.stringMatching(/plant has no state/));
    // B: 10,000 gross; PF 1,200 + ESI 75 statutory. 50% limit = 5,000: the 3,000 due fits, the 1,000 due is deferred.
    expect(amount(b, "PF")).toBe(1200);
    expect(amount(b, "ESI")).toBe(75);
    expect(amount(b, "ADVANCE")).toBe(3000);
    expect(b.componentsJson.warnings).toContainEqual(expect.stringMatching(/Salary advance recovery of 1000\.00 .* deferred .* above the 50% limit of wages/));
    expect(await shared.db.advanceDue.findMany({ orderBy: { id: "asc" }, select: { id: true, runId: true } })).toEqual([{ id: "due1", runId: aprilRun }, { id: "due2", runId: null }]);
  });

  it("lists payslips without calculation inputs, 50 a page, plant-scoped", async () => {
    as("ADMIN", "admin1");
    const body = await (await call(listPayslips, send("GET", "/api/payroll/payslips?month=2025-04"))).json();
    expect(body.pageSize).toBe(50);
    expect(body.payslips).toHaveLength(3);
    expect(body.payslips.every((p: Slip) => p.componentsJson.inputs === undefined && Array.isArray(p.componentsJson.lines))).toBe(true);
    expect(body.runs[0].totalsJson.settingsSnapshot).toBeUndefined();
    expect(body.runs[0].totalsJson.employees).toBe(3);
    expect(body).toMatchObject({ isApprover: true, canApprove: true, canPay: true });
    as("HR", "hrp");
    const plant = await (await call(listPayslips, send("GET", "/api/payroll/payslips?month=2025-04"))).json();
    expect(plant.payslips.map((p: Slip) => p.employeeId)).toEqual(["a"]);
    expect(plant).toMatchObject({ canApprove: false, canPay: false });
    expect((await call(listCompensation, send("GET", "/api/compensation"))).status).toBe(200);
  });

  it("runs months in order unless an administrator overrides with a reason", async () => {
    as("HR", "hr1");
    const refused = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-06" }));
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatch(/2025-05 has not been run/);
    expect((await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-06", force: true, reason: "May was paid outside the system" }))).status).toBe(403);
    as("ADMIN", "admin1");
    expect((await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-06", force: true, reason: "short" }))).status).toBe(400);
    // B's pay rises above the ESI ceiling; covered in April, B stays covered in June (same period, settings rates).
    await shared.db.employee.update({ where: { id: "b" }, data: { baseSalary: 25000 } });
    const forced = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-06", force: true, reason: "May was paid outside the system" }));
    expect(forced.status, await forced.clone().text()).toBe(200);
    const june = (await forced.json()).run.id as string;
    expect(await shared.db.auditLog.findFirst({ where: { action: "PAYROLL_SEQUENCE_OVERRIDDEN", entityId: june } })).toMatchObject({ metaJson: { previous: "2025-05", previousStatus: null } });
    const { b } = await slips(june);
    expect(amount(b, "ESI")).toBe(Math.ceil((Number((await shared.db.payslip.findFirstOrThrow({ where: { payrollRunId: june, employeeId: "b" } })).grossEarnings) * 0.75) / 100));
    expect(b.componentsJson.statutory).toMatchObject({ esiCovered: true });
  });

  it("record-payment waits for the salary-hold lock before reading held payslips", async () => {
    as("ADMIN", "admin1");
    expect((await call(decidePayroll, send("PATCH", "/api/payroll/run", { id: aprilRun, action: "approve" }))).status).toBe(200);
    await client.query(`SELECT pg_advisory_lock(hashtext('salary-hold:c:2025-04'))`);
    let settled = false;
    const paying = call(decidePayroll, send("PATCH", "/api/payroll/run", { id: aprilRun, action: "record-payment", reference: "APR-BANK" })).then((r) => { settled = true; return r; });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(settled).toBe(false);
    // A hold that commits while payment waits on the lock is held out of the batch.
    const slipA = await shared.db.payslip.findFirstOrThrow({ where: { payrollRunId: aprilRun, employeeId: "a" } });
    await shared.db.salaryHold.create({ data: { companyId: "c", employeeId: "a", month: "2025-04", reason: "Pending documents", status: "HELD", requestedById: "hr1", payslipId: slipA.id } });
    await client.query(`SELECT pg_advisory_unlock(hashtext('salary-hold:c:2025-04'))`);
    const response = await paying;
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await response.json()).heldPayslipIds).toEqual([slipA.id]);
  });

  it("does not block a month after one nobody was employed in", async () => {
    // Everyone (re)joins on 1 August: July had nobody on the rolls, so August needs no July run.
    await shared.db.employee.updateMany({ where: { companyId: "c" }, data: { dateOfJoining: new Date("2025-08-01") } });
    as("HR", "hr1");
    const august = await call(runPayroll, send("POST", "/api/payroll/run", { month: "2025-08" }));
    expect(august.status, await august.clone().text()).toBe(200);
    expect(await shared.db.auditLog.count({ where: { action: "PAYROLL_SEQUENCE_OVERRIDDEN" } })).toBe(1);
  });
});
