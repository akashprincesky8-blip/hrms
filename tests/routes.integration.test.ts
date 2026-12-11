import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: "u", email: "user@example.test", role: shared.role, companyId: "c", employeeId: "e", name: "Employee", tokenVersion: 0 }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as createClient } from "../src/app/api/clients/route";
import { POST as applyLeave } from "../src/app/api/leave/route";
import { POST as login } from "../src/app/api/auth/login/route";
import { POST as checkIn } from "../src/app/api/attendance/check-in/route";
import { POST as checkOut } from "../src/app/api/attendance/check-out/route";
import { POST as runPayroll } from "../src/app/api/payroll/run/route";

const post = (path: string, data: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);

describe("database-backed route workflows", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-route-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: false, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES ('e','c','E','First','Last','e@example.test','2020-01-01',now());
      INSERT INTO "LeaveType" (id,"companyId",name,code,"annualQuota") VALUES ('lt','c','Annual','AL',30);
      INSERT INTO "LeaveBalance" (id,"employeeId","leaveTypeId",year,entitled) VALUES ('lb','e','lt',2030,30);`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 30_000);

  beforeEach(() => { shared.role = "ADMIN"; });
  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }, 30_000);

  it("rolls back the client creation when its audit insertion fails", async () => {
    await client.query(`CREATE FUNCTION reject_client_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='CLIENT_CREATED' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_client_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION reject_client_audit()`);
    try {
      const response = await call(createClient, post("/api/clients", { code: "C1", name: "Test" }));
      expect(response.status).toBe(500);
      expect(await shared.db.client.count({ where: { companyId: "c", code: "C1" } })).toBe(0);
    } finally { await client.query('DROP TRIGGER reject_client_audit ON "AuditLog"; DROP FUNCTION reject_client_audit()'); }
  });

  it("allows only one of two concurrent overlapping leave requests", async () => {
    shared.role = "EMPLOYEE";
    const data = { leaveTypeId: "lt", startDate: "2030-01-07", endDate: "2030-01-07", reason: "Personal work" };
    const responses = await Promise.all([call(applyLeave, post("/api/leave", data)), call(applyLeave, post("/api/leave", data))]);
    expect(responses.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(await shared.db.leaveRequest.count({ where: { employeeId: "e" } })).toBe(1);
  });

  it("claims a check-in only once under concurrent requests", async () => {
    shared.role = "EMPLOYEE";
    const responses = await Promise.all([call(checkIn, post("/api/attendance/check-in", {})), call(checkIn, post("/api/attendance/check-in", {}))]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "e" } })).toBe(1);
  });

  it("closes an open check-in only once under concurrent requests", async () => {
    shared.role = "EMPLOYEE";
    const responses = await Promise.all([call(checkOut, post("/api/attendance/check-out", {})), call(checkOut, post("/api/attendance/check-out", {}))]);
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    expect(statuses.some((status) => status === 400 || status === 409)).toBe(true);
    expect(await shared.db.attendanceRecord.count({ where: { employeeId: "e", checkOutAt: { not: null } } })).toBe(1);
  });

  it("rolls payroll back if its completion audit fails", async () => {
    await client.query(`CREATE FUNCTION reject_payroll_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.action='PAYROLL_COMPLETED' THEN RAISE EXCEPTION 'audit unavailable'; END IF; RETURN NEW; END $$;
      CREATE TRIGGER reject_payroll_audit BEFORE INSERT ON "AuditLog" FOR EACH ROW EXECUTE FUNCTION reject_payroll_audit()`);
    try {
      const response = await call(runPayroll, post("/api/payroll/run", { month: "2025-01" }));
      expect(response.status).toBe(500);
      const run = await shared.db.payrollRun.findUniqueOrThrow({ where: { companyId_month: { companyId: "c", month: "2025-01" } } });
      expect(run.status).toBe("FAILED");
      expect(await shared.db.payslip.count({ where: { payrollRunId: run.id } })).toBe(0);
      expect(await shared.db.attendanceRecord.count({ where: { companyId: "c", date: { gte: new Date("2025-01-01"), lt: new Date("2025-02-01") } } })).toBe(0);
    } finally { await client.query('DROP TRIGGER reject_payroll_audit ON "AuditLog"; DROP FUNCTION reject_payroll_audit()'); }
  });

  it("refuses to pay a period using a salary that became effective later", async () => {
    await client.query(`INSERT INTO "SalaryStructure" (id,"companyId",name,"componentsJson") VALUES ('structure','c','Test','[]');
      INSERT INTO "EmployeeSalary" (id,"employeeId","structureId","basicAmount","effectiveFrom") VALUES ('salary','e','structure',10000,'2025-02-15')`);
    try {
      const response = await call(runPayroll, post("/api/payroll/run", { month: "2025-02" }));
      expect(response.status).toBe(409);
      expect((await response.json()).error).toMatch(/salary history/i);
      const run = await shared.db.payrollRun.findUniqueOrThrow({ where: { companyId_month: { companyId: "c", month: "2025-02" } } });
      expect(run.status).toBe("FAILED");
      expect(await shared.db.payslip.count({ where: { payrollRunId: run.id } })).toBe(0);
    } finally { await client.query(`DELETE FROM "EmployeeSalary" WHERE id='salary'; DELETE FROM "SalaryStructure" WHERE id='structure'`); }
  });

  it("limits a burst of concurrent wrong-password attempts", async () => {
    const requests = Array.from({ length: 15 }, () => call(login, post("/api/auth/login", { email: "missing@example.test", password: "wrong" })));
    const responses = await Promise.all(requests);
    expect(responses.filter((r) => r.status === 401).length).toBeLessThanOrEqual(10);
    expect(responses.some((r) => r.status === 429 || r.status === 409)).toBe(true);
  }, 30_000);
});
