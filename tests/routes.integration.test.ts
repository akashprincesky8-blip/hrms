import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u", employeeId: "e", loginMethod: undefined as undefined | string }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "Employee", tokenVersion: 0, loginMethod: shared.loginMethod }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
  // The attendance APIs now also accept the shared terminal's punch cookie.
  getPunchSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "Employee", tokenVersion: 0, loginMethod: shared.loginMethod }),
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as contractors, POST as mutateProvider } from "../src/app/api/contractors/route";
import { PATCH as updateEmployee } from "../src/app/api/employees/[id]/route";
import { GET as payrollExport } from "../src/app/api/tally/payroll/route";
import { POST as createClient } from "../src/app/api/clients/route";
import { GET as getLeave, POST as applyLeave } from "../src/app/api/leave/route";
import { POST as login } from "../src/app/api/auth/login/route";
import { GET as getShifts, POST as createShift } from "../src/app/api/shifts/route";
import { POST as createOrg } from "../src/app/api/departments/route";
import { GET as getAttendance } from "../src/app/api/attendance/route";
import { GET as getRegularizations, PATCH as reviewRegularization, POST as requestRegularization } from "../src/app/api/attendance/regularize/route";
import {POST as field,GET as getField} from '../src/app/api/field/route';
import {POST as finance,GET as getFinance} from '../src/app/api/finance/route';
import {POST as upload,GET as readDoc,PATCH as verifyDoc} from '../src/app/api/documents/route';
import {POST as compensationRoute} from '../src/app/api/compensation/route';
import {POST as settle, GET as settlementPdf} from '../src/app/api/settlements/route';
import {POST as tasks} from '../src/app/api/tasks/route';
import { addCalendarDays, currentMonth, dateOnlyInTimeZone } from "../src/lib/utils";
import { POST as checkIn } from "../src/app/api/attendance/check-in/route";
import { POST as checkOut } from "../src/app/api/attendance/check-out/route";
import { POST as submitLate, PATCH as reviewLate } from "../src/app/api/attendance/late-adjustments/route";
import { GET as payslips } from "../src/app/api/payroll/payslips/route";
import { PATCH as settingsPatch } from "../src/app/api/settings/route";
import { DEFAULT_PAYROLL_RULES } from "../src/lib/rules";
import { POST as runPayroll, PATCH as decidePayroll } from "../src/app/api/payroll/run/route";
import { GET as listLocations, POST as createLocation, PATCH as updateLocation, DELETE as deleteLocation } from "../src/app/api/locations/route";
import { GET as listLeaveTypes, POST as createLeaveType, PATCH as updateLeaveType, DELETE as deleteLeaveType } from "../src/app/api/leave/types/route";

const post = (path: string, data: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });
const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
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
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true /* we delete the temp dir ourselves, with retries */, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt","modulesJson") VALUES ('c','Company','C',now(),'{"contractors":true}'::jsonb);
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES ('e','c','E','First','Last','e@example.test','2020-01-01',now());
      INSERT INTO "LeaveType" (id,"companyId",name,code,"annualQuota") VALUES ('lt','c','Annual','AL',30);
      INSERT INTO "LeaveBalance" (id,"employeeId","leaveTypeId",year,entitled) VALUES ('lb','e','lt',2030,30);`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 120_000);

  beforeEach(async () => {
    shared.role = "ADMIN"; shared.sub = "u"; shared.employeeId = "e";
    // Module switches are per organization; tests that flip them start clean.
    await shared.db.company.update({ where: { id: "c" }, data: { modulesJson: { contractors: true } } });
    const { clearModuleCache } = await import("../src/lib/modules");
    clearModuleCache();
  });
  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    // Windows can hold the data directory briefly after postgres exits.
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("creates designations without department codes but still requires codes for departments", async () => {
    const designation = await call(createOrg, post("/api/departments", { kind: "DESIGNATION", name: "Supervisor", level: 2 }));
    expect(designation.status).toBe(201);
    expect(await shared.db.designation.findFirst({ where: { companyId: "c", title: "Supervisor", level: 2 } })).not.toBeNull();
    expect((await call(createOrg, post("/api/departments", { kind: "DEPARTMENT", name: "Operations" }))).status).toBe(400);
    expect((await call(createOrg, post("/api/departments", { kind: "DESIGNATION", name: "Bad", level: 0 }))).status).toBe(400);
  });

  it("returns the signed-in employee's today punch independently of month and other employees", async () => {
    const day = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    await shared.db.employee.create({ data: { id: "other", companyId: "c", employeeCode: "OTHER", firstName: "Other", lastName: "Person", email: "other@example.test", dateOfJoining: new Date("2020-01-01") } });
    await shared.db.attendanceRecord.create({ data: { id: "other-punch", employeeId: "other", companyId: "c", date: day, checkInAt: new Date(), status: "PRESENT" } });
    try {
      const first = await call(getAttendance, new Request("http://localhost/api/attendance?month=2020-01"));
      const empty = await first.json();
      expect(empty.todayRecord).toBeNull();
      expect(empty.openRecord).toBeNull();
      // Yesterday's open check-in with no overnight shift is a forgotten
      // checkout: the server refuses to close it, so it is not offered.
      await shared.db.attendanceRecord.create({ data: { id: "forgotten", employeeId: "e", companyId: "c", date: addCalendarDays(day, -1), checkInAt: new Date(), status: "PRESENT" } });
      const forgotten = await call(getAttendance, new Request("http://localhost/api/attendance?month=2020-01"));
      expect((await forgotten.json()).openRecord).toBeNull();
      await shared.db.attendanceRecord.delete({ where: { id: "forgotten" } });
      // An overnight shift (23:59 -> 23:58 next day) can still be closed at any time of day.
      const night = await shared.db.shiftType.create({ data: { companyId: "c", name: "Long night", code: "LN", startTime: "23:59", endTime: "23:58", breakMinutes: 0, isNightShift: true, workingDays: 7 } });
      await shared.db.attendanceRecord.create({ data: { id: "overnight", employeeId: "e", companyId: "c", date: addCalendarDays(day, -1), checkInAt: new Date(), status: "PRESENT", shiftTypeId: night.id } });
      const overnight = await call(getAttendance, new Request("http://localhost/api/attendance?month=2020-01"));
      expect((await overnight.json()).openRecord.id).toBe("overnight");
      await shared.db.attendanceRecord.create({ data: { id: "own-punch", employeeId: "e", companyId: "c", date: day, checkInAt: new Date(), status: "PRESENT" } });
      const second = await call(getAttendance, new Request("http://localhost/api/attendance?month=2020-01"));
      const own = await second.json();
      expect(own.todayRecord.id).toBe("own-punch");
      expect(own.openRecord.id).toBe("own-punch");
    } finally {
      await shared.db.attendanceRecord.deleteMany({ where: { id: { in: ["other-punch", "own-punch", "overnight", "forgotten"] } } });
      await shared.db.shiftType.deleteMany({ where: { companyId: "c", code: "LN" } });
      await shared.db.employee.delete({ where: { id: "other" } });
    }
  });

  it("lists and reviews regularizations, updating attendance only on approval", async () => {
    const make = async (id: string, day: string) => shared.db.regularizationRequest.create({ data: { id, employeeId: "e", date: new Date(day), checkInAt: new Date(`${day}T03:30:00Z`), checkOutAt: new Date(`${day}T12:30:00Z`), reason: "Missed punch" } });
    const review = (id: string, status: string) => call(reviewRegularization, new Request("http://localhost/api/attendance/regularize", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, status }) }));
    await make("reg-ok", "2031-03-01");
    await make("reg-reject", "2031-03-02");
    const listed = await call(getRegularizations, new Request("http://localhost/api/attendance/regularize"));
    expect((await listed.json()).requests.map((r: { id: string }) => r.id)).toContain("reg-ok");
    expect((await review("reg-ok", "APPROVED")).status).toBe(403);
    shared.employeeId = "reviewer";
    expect((await review("reg-ok", "APPROVED")).status).toBe(200);
    expect((await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "e", date: new Date("2031-03-01") } } })).isRegularized).toBe(true);
    expect((await review("reg-ok", "APPROVED")).status).toBe(409);
    expect((await review("reg-reject", "REJECTED")).status).toBe(200);
    expect(await shared.db.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: "e", date: new Date("2031-03-02") } } })).toBeNull();
    shared.role = "EMPLOYEE";
    expect((await review("reg-reject", "APPROVED")).status).toBe(403);
    await shared.db.attendanceRecord.deleteMany({ where: { employeeId: "e", date: new Date("2031-03-01") } });
    await shared.db.regularizationRequest.deleteMany({ where: { id: { in: ["reg-ok", "reg-reject"] } } });
  });

  it("refuses to overwrite approved leave or paid overtime when regularizing", async () => {
    shared.employeeId = "reviewer";
    for (const [id, day, blocked] of [["reg-leave", "2031-04-01", "leave"], ["reg-paid", "2031-04-02", "paid"], ["reg-half", "2031-04-03", "half"]]) {
      const date = new Date(day);
      await shared.db.regularizationRequest.create({ data: { id, employeeId: "e", date, checkInAt: new Date(`${day}T03:30:00Z`), checkOutAt: new Date(`${day}T12:30:00Z`), reason: "Missed punch" } });
      if (blocked === "leave") await shared.db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e", date, status: "ON_LEAVE" } });
      else if (blocked === "paid") await shared.db.overtimeLog.create({ data: { companyId: "c", employeeId: "e", date, status: "PAID", actualMinutes: 60, multiplier: 1.5 } });
      else await shared.db.leaveRequest.create({ data: { id: "half-leave", employeeId: "e", leaveTypeId: "lt", startDate: date, endDate: date, days: 0.5, isHalfDay: true, reason: "Half day", status: "APPROVED" } });
      const response = await call(reviewRegularization, new Request("http://localhost/api/attendance/regularize", { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ id, status: "APPROVED" }) }));
      expect(response.status).toBe(409);
      expect((await shared.db.regularizationRequest.findUniqueOrThrow({ where: { id } })).status).toBe("PENDING");
      if (blocked === "leave") expect((await shared.db.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: "e", date } } })).status).toBe("ON_LEAVE");
      else expect(await shared.db.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: "e", date } } })).toBeNull();
      await shared.db.attendanceRecord.deleteMany({ where: { employeeId: "e", date } });
      await shared.db.overtimeLog.deleteMany({ where: { employeeId: "e", date } });
      await shared.db.regularizationRequest.delete({ where: { id } });
      if (blocked === "half") await shared.db.leaveRequest.delete({ where: { id: "half-leave" } });
    }
  });

  it("exposes roster management only to HR and admin", async () => {
    shared.role = "MANAGER";
    const result = await call(getShifts, new Request("http://localhost/api/shifts"));
    expect((await result.json())).toMatchObject({ isApprover: true, canManage: false });
    expect((await call(createShift, post("/api/shifts", { action: "create", name: "X", code: "X", startTime: "09:00", endTime: "18:00" }))).status).toBe(403);
    shared.role = "EMPLOYEE";
    const worker = await call(getShifts, new Request("http://localhost/api/shifts"));
    expect((await worker.json())).toMatchObject({ isApprover: false, canManage: false });
  });

  it("keeps shift assignment dates non-overlapping and rejects backdating", async () => {
    const shift = await shared.db.shiftType.create({ data: { companyId: "c", name: "Demo", code: "DEMO", startTime: "09:00", endTime: "18:00" } });
    const day = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    const iso = (days: number) => addCalendarDays(day, days).toISOString().slice(0, 10);
    const assign = (date: string) => call(createShift, post("/api/shifts", { action: "assign", employeeId: "e", shiftTypeId: shift.id, startDate: date }));
    try {
      expect((await assign(iso(-1))).status).toBe(409);
      expect((await assign(iso(1))).status).toBe(201);
      expect((await assign(iso(1))).status).toBe(409);
      expect((await assign(iso(3))).status).toBe(201);
      const entries = await shared.db.shiftAssignment.findMany({ where: { employeeId: "e" }, orderBy: { startDate: "asc" } });
      expect(entries).toHaveLength(2);
      expect(entries[0].endDate?.toISOString().slice(0, 10)).toBe(iso(2));
      expect(entries[1].endDate).toBeNull();
      expect((await assign(iso(2))).status).toBe(409);
    } finally {
      await shared.db.shiftAssignment.deleteMany({ where: { employeeId: "e" } });
      await shared.db.shiftType.delete({ where: { id: shift.id } });
    }
  });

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
    const statuses = responses.map((r) => r.status);
    expect(statuses.filter((status) => status === 200)).toHaveLength(1);
    // The loser may observe an existing check-in before the atomic claim,
    // or lose the claim itself, depending on scheduling.
    expect(statuses.some((status) => status === 400 || status === 409)).toBe(true);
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
    await shared.db.employee.update({where:{id:"e"},data:{baseSalary:25000}});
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

  it("manages locations with paired coordinates, tenant scoping and an in-use delete guard", async () => {
    expect((await call(createLocation, post("/api/locations", { name: "Half", geoLat: 18.5 }))).status).toBe(400);
    expect((await call(createLocation, post("/api/locations", { name: "Tiny", geoLat: 18.5, geoLng: 73.8, geoFenceRadiusM: 5 }))).status).toBe(400);
    const created = await call(createLocation, post("/api/locations", { name: "Pune Plant", address: "MIDC", geoLat: 18.6298, geoLng: 73.7997 }));
    expect(created.status).toBe(201);
    const { location } = await created.json();
    expect(location.geoFenceRadiusM).toBe(200);
    expect((await call(createLocation, post("/api/locations", { name: "Pune Plant" }))).status).toBe(409);

    const cleared = await call(updateLocation, send("PATCH", `/api/locations?id=${location.id}`, { geoLat: null, geoLng: null, geoFenceRadiusM: 300 }));
    expect((await cleared.json()).location).toMatchObject({ geoLat: null, geoLng: null, geoFenceRadiusM: 300 });

    shared.role = "EMPLOYEE";
    const hidden = (await (await call(listLocations, new Request("http://localhost/api/locations"))).json()).locations.find((l: { id: string }) => l.id === location.id);
    expect(hidden).not.toHaveProperty("geoLat");
    expect((await call(deleteLocation, send("DELETE", `/api/locations?id=${location.id}`))).status).toBe(403);
    shared.role = "ADMIN";

    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('other','Other','O',now()); INSERT INTO "Location" (id,"companyId",name) VALUES ('foreign-loc','other','Theirs')`);
    try {
      expect((await call(updateLocation, send("PATCH", "/api/locations?id=foreign-loc", { name: "Mine" }))).status).toBe(404);
      expect((await call(deleteLocation, send("DELETE", "/api/locations?id=foreign-loc"))).status).toBe(404);
    } finally { await client.query(`DELETE FROM "Location" WHERE id='foreign-loc'; DELETE FROM "Company" WHERE id='other'`); }

    await shared.db.employee.update({ where: { id: "e" }, data: { locationId: location.id } });
    try {
      expect((await call(deleteLocation, send("DELETE", `/api/locations?id=${location.id}`))).status).toBe(409);
    } finally { await shared.db.employee.update({ where: { id: "e" }, data: { locationId: null } }); }
    expect((await call(deleteLocation, send("DELETE", `/api/locations?id=${location.id}`))).status).toBe(200);
    expect(await shared.db.auditLog.count({ where: { entity: "Location", entityId: location.id } })).toBe(3);
  });

  it("manages leave types and refuses to delete one that balances depend on", async () => {
    expect((await call(createLeaveType, post("/api/leave/types", { name: "Bad", code: "a b" }))).status).toBe(400);
    expect((await call(createLeaveType, post("/api/leave/types", { name: "Dup", code: "al" }))).status).toBe(409);
    const created = await call(createLeaveType, post("/api/leave/types", { name: "Comp Off", code: "co", annualQuota: 0, maxCarryForward: 5 }));
    expect(created.status).toBe(201);
    const { leaveType } = await created.json();
    expect(leaveType).toMatchObject({ code: "CO", isPaid: true, isCarryForward: false, maxCarryForward: 0 });

    const updated = await call(updateLeaveType, send("PATCH", `/api/leave/types?id=${leaveType.id}`, { isCarryForward: true, maxCarryForward: 4, isPaid: false }));
    expect((await updated.json()).leaveType).toMatchObject({ isCarryForward: true, maxCarryForward: 4, isPaid: false });
    expect((await call(updateLeaveType, send("PATCH", `/api/leave/types?id=${leaveType.id}`, { code: "AL" }))).status).toBe(409);

    shared.role = "MANAGER";
    expect((await call(createLeaveType, post("/api/leave/types", { name: "Nope", code: "NO" }))).status).toBe(403);
    shared.role = "ADMIN";

    const rows = (await (await call(listLeaveTypes, new Request("http://localhost/api/leave/types"))).json()).leaveTypes;
    expect(rows.find((t: { code: string }) => t.code === "AL").balanceCount).toBeGreaterThan(0);
    expect((await call(deleteLeaveType, send("DELETE", "/api/leave/types?id=lt"))).status).toBe(409);
    expect(await shared.db.leaveBalance.count({ where: { leaveTypeId: "lt" } })).toBeGreaterThan(0);
    expect((await call(deleteLeaveType, send("DELETE", `/api/leave/types?id=${leaveType.id}`))).status).toBe(200);
  });

  it("refuses regularization for future punches or days before joining", async () => {
    const tomorrow = addCalendarDays(dateOnlyInTimeZone(new Date(), "Asia/Kolkata"), 1).toISOString().slice(0, 10);
    const future = await call(requestRegularization, post("/api/attendance/regularize", { date: tomorrow, checkIn: "09:00", checkOut: "18:00", reason: "Future" }));
    expect(future.status).toBe(400);
    expect((await future.json()).error).toMatch(/future/i);
    const early = await call(requestRegularization, post("/api/attendance/regularize", { date: "2019-06-03", checkIn: "09:00", checkOut: "18:00", reason: "Before joining" }));
    expect(early.status).toBe(400);
    expect((await early.json()).error).toMatch(/joining/i);
  });

  it("lists a projected opening balance for leave types not used yet this year", async () => {
    const type = await shared.db.leaveType.create({ data: { companyId: "c", name: "Marriage Leave", code: "ML", annualQuota: 3 } });
    try {
      const body = await (await call(getLeave, new Request("http://localhost/api/leave"))).json();
      const ml = body.balances.find((b: { leaveTypeId: string }) => b.leaveTypeId === type.id);
      expect(ml).toMatchObject({ projected: true, entitled: "3", used: "0", pending: "0" });
      expect(await shared.db.leaveBalance.count({ where: { leaveTypeId: type.id } })).toBe(0);
    } finally { await shared.db.leaveType.delete({ where: { id: type.id } }); }
  });

  it("does not let a manager review their own regularization", async () => {
    const own = await shared.db.regularizationRequest.create({ data: { employeeId: "e", date: new Date("2024-03-04"), checkInAt: new Date("2024-03-04T03:30:00Z"), checkOutAt: new Date("2024-03-04T12:30:00Z"), reason: "Own request" } });
    try {
      shared.role = "MANAGER";
      const response = await call(reviewRegularization, send("PATCH", "/api/attendance/regularize", { id: own.id, status: "APPROVED" }));
      expect(response.status).toBe(403);
      expect((await shared.db.regularizationRequest.findUniqueOrThrow({ where: { id: own.id } })).status).toBe("PENDING");
    } finally { await shared.db.regularizationRequest.delete({ where: { id: own.id } }); }
  });

  it("limits employees to their own approved payslips and logs restricted settings attempts", async () => {
    shared.role = "EMPLOYEE";
    const own = await call(payslips,new Request("http://localhost/api/payroll/payslips?month=2024-11"));
    expect(own.status).toBe(200);
    const body = await own.json();
    expect(body.isApprover).toBe(false);
    expect(body.runs).toEqual([]);
    expect(body.payslips.every((p: { employeeId: string }) => p.employeeId === "e")).toBe(true);
    shared.employeeId = undefined as unknown as string;
    expect((await call(payslips,new Request("http://localhost/api/payroll/payslips"))).status).toBe(403);
    shared.employeeId = "e";
    shared.role = "ADMIN";
    expect((await call(settingsPatch,send("PATCH","/api/settings",{payrollRules:{...DEFAULT_PAYROLL_RULES,countryPreset:"NONE"}}))).status).toBe(403);
    expect(await shared.db.auditLog.count({where:{action:"STATUTORY_CHANGE_DENIED"}})).toBe(1);
  });

  it("blocks unresolved punches before payment", async () => {
    await shared.db.attendanceRecord.create({data:{companyId:"c",employeeId:"e",date:new Date("2024-11-06"),status:"PRESENT",checkInAt:new Date("2024-11-06T04:00Z")}});
    const response = await call(runPayroll,post("/api/payroll/run",{month:"2024-11"}));
    expect(response.status).toBe(409);
    expect((await response.json()).error).toMatch(/incomplete punch/);
  });

  it("keeps raw late time through rejection, partial approval, calculation, independent approval and payment", async () => {
    const date = new Date("2024-12-05");
    await shared.db.employee.update({where:{id:"e"},data:{baseSalary:26000}});
    await shared.db.companySettings.upsert({where:{companyId:"c"},create:{companyId:"c",otRuleJson:{},payrollJson:{},lateRuleJson:{deductionType:"PER_MINUTE",perMinuteAmount:2}},update:{lateRuleJson:{deductionType:"PER_MINUTE",perMinuteAmount:2}}});
    const row = await shared.db.attendanceRecord.create({data:{companyId:"c",employeeId:"e",date,status:"LATE",lateMinutes:90,appliedGraceMinutes:15,workedMinutes:780,checkInAt:new Date("2024-12-05T05:00Z"),checkOutAt:new Date("2024-12-05T18:00Z")}});
    const ot = await shared.db.overtimeLog.create({data:{companyId:"c",employeeId:"e",date,status:"APPROVED",actualMinutes:300,otType:"WEEKDAY"}});
    const path = "/api/attendance/late-adjustments";
    for (const approvedMinutes of [0,30]) {
      shared.role = "EMPLOYEE"; shared.employeeId = "e";
      const response = await call(submitLate,post(path,{attendanceId:row.id,requestedMinutes:60,reason:"Client visit"}));
      expect(response.status).toBe(201);
      const {request} = await response.json();
      const decision = () => call(reviewLate,send("PATCH",path,{id:request.id,approvedMinutes,note:"Reviewed"}));
      shared.role = "HR";
      expect((await decision()).status).toBe(403);
      shared.employeeId = "reviewer";
      expect((await decision()).status).toBe(200);
      expect((await decision()).status).toBe(409);
      expect(await shared.db.attendanceRecord.findUnique({where:{id:row.id}})).toMatchObject({adjustedMinutes:approvedMinutes,lateMinutes:90,checkInAt:row.checkInAt});
    }
    const runPath = "/api/payroll/run";
    const calculated = await call(runPayroll,post(runPath,{month:"2024-12"}));
    expect(calculated.status).toBe(200);
    const {run} = await calculated.json();
    const slip = await shared.db.payslip.findFirstOrThrow({where:{payrollRunId:run.id}});
    expect(Number(slip.lateDeduction)).toBe(90);
    const log = () => shared.db.overtimeLog.findUnique({where:{id:ot.id}});
    expect(await log()).toMatchObject({actualMinutes:300,payableMinutes:240,status:"APPROVED"});
    shared.role = "ADMIN";
    const approve = () => call(decidePayroll,send("PATCH",runPath,{id:run.id,action:"approve"}));
    const pay = () => call(decidePayroll,send("PATCH",runPath,{id:run.id,action:"record-payment",reference:"BANK-456",bankLedger:"A & B Bank",paymentDate:"2025-01-05"}));
    expect((await approve()).status).toBe(409);
    shared.sub = "other-admin";
    expect((await pay()).status).toBe(409);
    const preview = () => call(payrollExport,new Request("http://localhost/api/tally/payroll?month=2024-12"));
    expect((await preview()).status).toBe(409);
    expect((await approve()).status).toBe(200);
    expect((await preview()).status).toBe(200);
    const payments=()=>call(payrollExport,new Request("http://localhost/api/tally/payroll?month=2024-12&type=payments"));
    expect((await payments()).status).toBe(409);
    expect((await pay()).status).toBe(200);
    const xml=await (await payments()).text();
    expect(xml).toContain('VCHTYPE="Payment"');
    expect(xml).toContain('A &amp; B Bank');
    expect(xml).toContain('<DATE>20250105</DATE>');
    expect(xml).toContain(`<AMOUNT>-${Number(slip.netPay).toFixed(2)}</AMOUNT>`);
    expect((await pay()).status).toBe(409);
    expect(await log()).toMatchObject({actualMinutes:300,payableMinutes:240,status:"PAID"});
  });

  it("isolates contractor rosters by month, provider and role and locks them with payroll", async () => {
    const path = "/api/contractors";
    const create = async (name:string) => (await (await call(mutateProvider,post(path,{action:"create",name,contactPerson:"",phone:"",licenseNo:""}))).json()).id;
    const first = await create("First");
    const second = await create("Second");
    await shared.db.employee.update({where:{id:"e"},data:{employmentType:"CONTRACT"}});
    const assign = (id:string,month:string) => call(mutateProvider,post(path,{id,month,action:"assign",code:"E"}));
    const list = (id:string) => call(contractors,new Request(`http://localhost/api/contractors?id=${id}&month=2024-03`));
    expect((await assign(first,"2024-03")).status).toBe(200);
    expect((await assign(second,"2024-03")).status).toBe(409);
    expect((await assign(second,"2024-04")).status).toBe(200);
    expect((await (await list(first)).json()).workers).toHaveLength(1);
    expect((await (await list(second)).json()).workers).toHaveLength(0);
    await shared.db.payrollRun.create({data:{companyId:"c",month:"2024-06",status:"LOCKED"}});
    expect((await assign(first,"2024-06")).status).toBe(409);
    shared.role = "EMPLOYEE";
    expect((await list(first)).status).toBe(403);
  });

  it("keeps a monthly basic revision and the preceding salary without adding allowances", async () => {
    const employee = await shared.db.employee.create({data:{companyId:"c",firstName:"A",lastName:"B",employeeCode:"REV",email:"rev@example.test",dateOfJoining:new Date("2020-01-02"),baseSalary:20000}});
    const response = await updateEmployee(send("PATCH",`/api/employees/${employee.id}`,{baseSalary:30000}),{params:Promise.resolve({id:employee.id})});
    expect(response.status).toBe(200);
    const rows = await shared.db.salaryRevision.findMany({where:{employeeId:employee.id},orderBy:{effectiveFrom:"asc"}});
    expect(rows.map(r=>Number(r.basicAmount))).toEqual([20000,30000]);
    expect(rows[1].effectiveFrom.getUTCDate()).toBe(1);
  });

  it("keeps HR away from admin records and from their own pay, bank and status", async () => {
    const patch = (id: string, data: unknown) => updateEmployee(send("PATCH", `/api/employees/${id}`, data), { params: Promise.resolve({ id }) });
    const adminUser = await shared.db.user.create({ data: { companyId: "c", email: "boss@example.test", passwordHash: "x", role: "ADMIN" } });
    const admin = await shared.db.employee.create({ data: { companyId: "c", firstName: "Ad", lastName: "Min", employeeCode: "ADM1", email: "boss@example.test", dateOfJoining: new Date("2020-01-02"), userId: adminUser.id } });
    const hrUser = await shared.db.user.create({ data: { companyId: "c", email: "hr1@example.test", passwordHash: "x", role: "HR" } });
    const hr = await shared.db.employee.create({ data: { companyId: "c", firstName: "H", lastName: "R", employeeCode: "HR1", email: "hr1@example.test", dateOfJoining: new Date("2020-01-02"), baseSalary: 30000, userId: hrUser.id } });
    shared.role = "HR"; shared.sub = hrUser.id; shared.employeeId = hr.id;

    expect((await patch(admin.id, { status: "EXITED" })).status).toBe(403);
    expect((await shared.db.user.findUniqueOrThrow({ where: { id: adminUser.id } })).isActive).toBe(true);
    expect((await patch(hr.id, { baseSalary: 90000 })).status).toBe(403);
    expect((await patch(hr.id, { bankAccount: "123456789" })).status).toBe(403);
    expect((await patch(hr.id, { phone: "9999999999" })).status).toBe(200);

    // A login an admin switched off stays off when HR moves the record between active statuses.
    const workerUser = await shared.db.user.create({ data: { companyId: "c", email: "off@example.test", passwordHash: "x", role: "EMPLOYEE", isActive: false } });
    const worker = await shared.db.employee.create({ data: { companyId: "c", firstName: "W", lastName: "K", employeeCode: "OFF1", email: "off@example.test", dateOfJoining: new Date("2020-01-02"), userId: workerUser.id } });
    expect((await patch(worker.id, { status: "ON_LEAVE" })).status).toBe(200);
    expect((await shared.db.user.findUniqueOrThrow({ where: { id: workerUser.id } })).isActive).toBe(false);
  });

  it("refuses to exit the last active administrator", async () => {
    await shared.db.user.updateMany({ where: { companyId: "c", role: "ADMIN" }, data: { isActive: false } });
    const lastUser = await shared.db.user.create({ data: { companyId: "c", email: "last@example.test", passwordHash: "x", role: "ADMIN" } });
    const last = await shared.db.employee.create({ data: { companyId: "c", firstName: "L", lastName: "A", employeeCode: "LAST", email: "last@example.test", dateOfJoining: new Date("2020-01-02"), userId: lastUser.id } });
    shared.role = "ADMIN"; shared.sub = "someone-else"; shared.employeeId = "e";
    const response = await updateEmployee(send("PATCH", `/api/employees/${last.id}`, { status: "EXITED" }), { params: Promise.resolve({ id: last.id }) });
    expect(response.status).toBe(400);
    await shared.db.user.update({ where: { id: lastUser.id }, data: { role: "EMPLOYEE" } });
  });

  it("limits a code + PIN terminal session to its own attendance even for HR", async () => {
    shared.role = "HR"; shared.loginMethod = "code"; shared.employeeId = "e";
    try {
      const response = await call(getAttendance, send("GET", "/api/attendance?month=2030-01"));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.isApprover).toBe(false);
      expect((body.records as { employeeId: string }[]).every((r) => r.employeeId === "e")).toBe(true);
    } finally {
      shared.loginMethod = undefined;
    }
  });

  it("requires re-review of a revised correction and retains the prior submission", async () => {
    const path = "/api/attendance/regularize";
    const submit = (reason:string) => call(requestRegularization,post(path,{date:"2023-08-10",checkIn:"09:00",checkOut:"18:00",reason}));
    const first = (await (await submit("Original reason")).json()).request;
    const second = (await (await submit("Revised reason")).json()).request;
    expect(second.revision).toBe(first.revision + 1);
    shared.employeeId = "reviewer";
    const review = (revision:number) => call(reviewRegularization,send("PATCH",path,{id:first.id,revision,status:"APPROVED"}));
    expect((await review(first.revision)).status).toBe(409);
    expect((await review(second.revision)).status).toBe(200);
    const history = await shared.db.auditLog.findMany({where:{entityId:first.id,action:"REGULARIZATION_SUBMITTED"}});
    expect(history).toHaveLength(2);
    expect(JSON.stringify(history)).toContain("Original reason");
  });

  it("rejects an enforced punch with no configured location and records the denial", async () => {
    await shared.db.companySettings.upsert({where:{companyId:"c"},create:{companyId:"c",otRuleJson:{},payrollJson:{},lateRuleJson:{},enforceGeoFence:true},update:{enforceGeoFence:true}});
    shared.employeeId = (await shared.db.employee.create({data:{companyId:"c",employeeCode:"NO-SITE",firstName:"No",lastName:"Site",email:"nosite@example.test",dateOfJoining:new Date("2021-01-01")}})).id;
    shared.role = "EMPLOYEE";
    const response = await call(checkIn,post("/api/attendance/check-in",{lat:18,lng:74,accuracy:10}));
    expect(response.status).toBe(403);
    expect(await shared.db.auditLog.count({where:{action:"GEOFENCE_DENIED",entityId:shared.employeeId}})).toBe(1);
  });

  it('requires the assigned client geofence, preserves official duty and blocks checkout while outside',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    try{
    vi.setSystemTime(new Date('2032-04-12T03:30:00Z'));
    const emp=await shared.db.employee.create({data:{companyId:'c',employeeCode:'SITE',firstName:'Field',lastName:'Staff',email:'site@example.test',dateOfJoining:new Date('2026-01-01'),baseSalary:20000}});
    const customer=await shared.db.client.create({data:{companyId:'c',code:'SITE',name:'Customer'}});
    const shift=await shared.db.shiftType.create({data:{companyId:'c',name:'Site',code:'SITE',startTime:'09:00',endTime:'18:00',breakMinutes:60}});
    const change=(d:object)=>call(field,post('/api/field',d));
    const coords={lat:18.5,lng:73.8,accuracy:10};
    const {id:siteId}=await(await change({action:'site',clientId:customer.id,name:'Factory',address:'Pune',radius:100,...coords})).json();
    const assignment={action:'assign',code:'SITE',siteId,shiftId:shift.id,start:'2032-04-12',end:'2032-04-12',purpose:'Inspection',supervisor:'Client supervisor'};
    expect((await change(assignment)).status).toBe(200);
    const asWorker=()=>{shared.role='EMPLOYEE';shared.employeeId=emp.id;shared.sub='staff'};
    const asHR=()=>{shared.role='HR';shared.employeeId='e';shared.sub='hr'};
    asWorker();
    expect((await change(assignment)).status).toBe(403);
    for(const point of [{},{...coords,lat:19},{...coords,accuracy:500}])expect((await call(checkIn,post('/api/attendance/check-in',point))).status).toBe(403);
    expect((await call(checkIn,post('/api/attendance/check-in',coords))).status).toBe(200);
    const {id}=await(await change({action:'request',kind:'Official',destination:'Lab',reason:'Collect report',expected:'2032-04-12T06:30:00Z'})).json();
    expect((await change({action:'exit',id,...coords})).status).toBe(409);
    asHR();
    const review={action:'review',id,note:'Private',decision:'UNPAID'};
    expect((await change(review)).status).toBe(400);
    expect((await change({...review,decision:'PAID'})).status).toBe(200);
    asWorker();
    expect((await change({action:'exit',id,...coords,lat:19})).status).toBe(403);
    expect((await change({action:'exit',id,...coords})).status).toBe(200);
    expect((await call(checkOut,post('/api/attendance/check-out',coords))).status).toBe(409);
    vi.setSystemTime(new Date('2032-04-12T04:30:00Z'));
    expect((await change({action:'return',id,...coords})).status).toBe(200);
    expect((await change({action:'return',id,...coords})).status).toBe(409);
    vi.setSystemTime(new Date('2032-04-12T12:30:00Z'));
    expect((await call(checkOut,post('/api/attendance/check-out',{...coords,lng:70}))).status).toBe(403);
    expect((await call(checkOut,post('/api/attendance/check-out',coords))).status).toBe(200);
    const view=await(await call(getField,new Request('http://localhost/api/field?month=2032-04'))).json();
    expect(view.assignments[0].attendance).toMatchObject({workedMinutes:480,inDistance:0,outDistance:0,otMinutes:0});
    expect(view.passes[0].minutes).toBe(60);
    for(const key of ['note','paid','exitPoint','returnPoint'])expect(view.passes[0]).not.toHaveProperty(key);
    }finally{vi.useRealTimers()}
  });

  it('only recovers funded advances and keeps petty cash and reimbursements separate',async()=>{
    const change=(d:object)=>call(finance,post('/api/finance',d));
    const list=async()=> (await call(getFinance,new Request('http://localhost/api/finance'))).json();
    const month=currentMonth(new Date(),'Asia/Kolkata');
    shared.role='EMPLOYEE';
    expect((await change({action:'advance',amount:100,reason:'Emergency'})).status).toBe(200);
    expect((await change({action:'expense',amount:120,reason:'Bus',category:'Travel',date:'2024-01-01'})).status).toBe(200);
    const data=await list();const loan=data.advances[0].id,expense=data.expenses[0].id;
    const review=(type:string,id:string)=>change({action:'review',type,id,note:'Verified',approve:true});
    shared.role='HR';
    expect((await review('advance',loan)).status).toBe(409);
    shared.employeeId='reviewer';shared.sub='hr';
    expect((await review('advance',loan)).status).toBe(200);
    expect((await review('expense',expense)).status).toBe(200);
    const fund=()=>change({action:'pay',type:'advance',id:loan,reference:'Bank #7',month,count:3});
    expect((await fund()).status).toBe(403);
    shared.role='ADMIN';
    expect((await fund()).status).toBe(200);
    expect((await fund()).status).toBe(409);
    expect((await change({action:'pay',type:'expense',id:expense,reference:'Bank #8'})).status).toBe(200);
    expect((await list()).advances[0].dues.map((r:{amount:string})=>Number(r.amount))).toEqual([33.34,33.33,33.33]);
    for(const direction of ['IN','OUT']) expect((await change({action:'cash',category:'Office',amount:direction==='IN'?50:75,direction,voucher:direction,date:'2024-01-01',reason:'Office expense'})).status).toBe(200);
    const cash=(await list()).cash;
    const voucher=(v:string)=>cash.find((r:{voucher:string})=>r.voucher===v).id;
    expect((await review('cash',voucher('IN'))).status).toBe(409);
    shared.sub='admin2';
    expect((await review('cash',voucher('IN'))).status).toBe(200);
    expect((await review('cash',voucher('OUT'))).status).toBe(409);
    expect((await list()).balance).toBe(50);
    shared.role='EMPLOYEE';shared.employeeId='e';
    const personal=await list();expect(personal.cash).toEqual([]);expect(personal.advances[0]).not.toHaveProperty('dues');
  });

  it('encrypts documents, restricts reads and requires independent verification',async()=>{
    vi.stubEnv('DOCUMENT_KEY_HEX','ab'.repeat(32));
    try{
    const form=new FormData();form.set('category','Resume');form.set('file',new Blob(['%PDF-1.4 confidential']),'file.pdf');
    const req=new Request('http://localhost/api/documents',{method:'POST',body:form});
    req.headers.set('content-length',String((await req.clone().arrayBuffer()).byteLength));
    const res=await call(upload,req);expect(res.status).toBe(201);
    const {id}=await res.json();const doc=await shared.db.document.findUniqueOrThrow({where:{id}});
    expect(Buffer.from(doc.encrypted!).toString()).not.toContain('confidential');
    const read=()=>call(readDoc,new Request(`http://localhost/api/documents?id=${id}`));
    const verify=()=>call(verifyDoc,send('PATCH','/api/documents',{id,status:'APPROVED',remarks:'checked'}));
    expect((await verify()).status).toBe(409);
    shared.role='EMPLOYEE';expect(await(await read()).text()).toBe('%PDF-1.4 confidential');
    shared.employeeId='another';expect((await read()).status).toBe(404);
    shared.role='HR';expect((await verify()).status).toBe(200);expect((await verify()).status).toBe(409);
    }finally{vi.unstubAllEnvs()}
  });

  it('roles, completes, reopens and reminds internal tasks while refusing after closure',async()=>{
    const hr=await shared.db.user.create({data:{companyId:'c',role:'HR',email:'hr@example.test',passwordHash:'unused'}});
    const action=(d:object)=>call(tasks,post('/api/tasks',d));
    expect((await action({action:'create',title:'Verify payroll',priority:'High',due:'2030-01-01',assignedTo:hr.id})).status).toBe(200);
    const {id}=await shared.db.hRTask.findFirstOrThrow({where:{assignedTo:hr.id}});
    shared.role='EMPLOYEE';expect((await action({action:'comment',id,body:'Hello'})).status).toBe(403);
    shared.role='HR';expect((await action({action:'submit',id,body:'Complete'})).status).toBe(404);
    shared.sub=hr.id;expect((await action({action:'submit',id,body:'Complete'})).status).toBe(200);
    shared.role='ADMIN';shared.sub='u';
    const approve=()=>action({action:'review',id,body:'Approved',approve:true});
    expect((await approve()).status).toBe(200);expect((await approve()).status).toBe(409);
  });

  it('separates reviewed employer costs from take-home pay and guards scheduled recoveries',async()=>{
    vi.useFakeTimers({toFake:['Date']});
    vi.stubEnv('COMPLIANCE_REVIEWERS','compliance-admin');
    try{
    vi.setSystemTime(new Date('2035-03-17T06:00:00Z'));
    const date=new Date('2035-03-05');
    const employee=await shared.db.employee.create({data:{companyId:'c',employeeCode:'FINAL',firstName:'Test',lastName:'Exit',email:'final@sample.test',dateOfJoining:new Date('2035-03-01'),baseSalary:26000}});
    const terms={state:'Test state',category:'Test category',eligibility:'Test only',source:'Synthetic fixture',minimum:12000,pfWageCeiling:15000,pfEmployeeRate:10,pfEmployerRate:11,esiGrossCeiling:21000,esiEmployeeRate:1,esiEmployerRate:2,insurance:100,mediclaim:30,transport:100,food:200,gratuityProvision:500,welfareEmployee:5,welfareEmployer:10,ptAnnualSlabs:[{from:0,to:999999,monthly:10}]};
    const policy=(data:object)=>call(compensationRoute,post('/api/compensation',data));
    expect((await policy({action:'propose',code:'FINAL',start:'2035-03',end:'2035-12',terms})).status).toBe(200);
    const proposal=await shared.db.compensationPolicy.findFirstOrThrow({where:{employeeId:employee.id}});
    const approve=()=>policy({action:'review',id:proposal.id,approve:true,note:'Reviewed test data'});
    expect((await approve()).status).toBe(403);
    shared.sub='compliance-admin';expect((await approve()).status).toBe(200);
    await shared.db.employee.updateMany({where:{companyId:'c',baseSalary:0},data:{baseSalary:20000}});
    await shared.db.attendanceRecord.create({data:{employeeId:employee.id,date,companyId:'c',status:'PRESENT',workedMinutes:420,checkInAt:new Date('2035-03-05T03:30:00Z'),checkOutAt:new Date('2035-03-05T12:30:00Z')}});
    await shared.db.gatePass.create({data:{employeeId:employee.id,date,kind:'Personal',reason:'Test',destination:'Test',expectedAt:date,status:'APPROVED',paid:false,exitAt:new Date('2035-03-05T04:00:00Z'),returnAt:new Date('2035-03-05T05:00:00Z'),minutes:60}});
    const advance=await shared.db.salaryAdvance.create({data:{employeeId:employee.id,reason:'Test',amount:200,paidAt:date,status:'APPROVED'}});
    await shared.db.advanceDue.createMany({data:['2035-03-01','2035-04-01'].map(day=>({employeeId:employee.id,advanceId:advance.id,date:new Date(day),amount:100}))});
    vi.setSystemTime(new Date('2035-04-10T06:00:00Z'));
    await shared.db.employee.update({where:{id:employee.id},data:{status:'EXITED',dateOfLeaving:new Date('2035-03-31')}});
    // Earlier months of this company were run in 2024-25: 2035-03 runs out of sequence by an administrator override (audit L2).
    shared.role='ADMIN';
    const run=await call(runPayroll,post('/api/payroll/run',{month:'2035-03',force:true,reason:'Synthetic far-future fixture month'}));
    expect(run.status,await run.clone().text()).toBe(200);
    const id=(await run.json()).run.id;
    const slip=await shared.db.payslip.findFirstOrThrow({where:{employeeId:employee.id,payrollRunId:id}});
    expect(slip.componentsJson).toMatchObject({cost:{monthly:28580,annual:342960},policyId:proposal.id,lines:expect.arrayContaining([expect.objectContaining({code:'GATE',amount:125}),expect.objectContaining({code:'ADVANCE',amount:100})])});
    shared.sub='independent';
    for(const action of ['approve','record-payment'])expect((await call(decidePayroll,send('PATCH','/api/payroll/run',{action,id,reference:'bank-final'}))).status).toBe(200);
    const exit=(input:object)=>call(settle,post('/api/settlements',input));
    const preparation={action:'prepare',code:'FINAL',receiver:'E',pendingWork:'None',assets:'Returned',access:'Revoked',clearance:'HR',arrears:0,leave:200,overtime:0,bonus:100,gratuity:500,gratuityBasis:'Test',other:0,notice:0,deductions:0};
    // Without a salary row gratuity falls back to the payroll wage basis; a
    // claimed amount above that statutory entitlement is still refused and
    // must not reserve recoveries.
    expect((await exit(preparation)).status).toBe(409);
    const structure=await shared.db.salaryStructure.create({data:{companyId:'c',name:'Exit wages',componentsJson:[]}});
    await shared.db.employeeSalary.create({data:{employeeId:employee.id,structureId:structure.id,basicAmount:26000,effectiveFrom:new Date('2035-03-01')}});
    expect((await exit(preparation)).status).toBe(409); // ineligible, even below the statutory ceiling
    expect(await shared.db.exitCase.count({where:{employeeId:employee.id}})).toBe(0);
    expect((await exit({action:'prepare',code:'FINAL',receiver:'E',pendingWork:'None',assets:'Returned',access:'Revoked',clearance:'HR',arrears:0,leave:200,overtime:0,bonus:100,gratuity:0,gratuityBasis:'Ineligible; discretionary payment separately',other:500,notice:0,deductions:0})).status).toBe(200);
    const row=await shared.db.exitCase.findFirstOrThrow({where:{employeeId:employee.id}});
    expect(Number(row.net)).toBe(700);
    const decision={action:'review',id:row.id,approve:true,note:'Cleared'};
    expect((await exit(decision)).status).toBe(409);shared.sub='reviewer';expect((await exit(decision)).status).toBe(200);
    const pay=()=>exit({action:'pay',id:row.id,reference:'Bank 24',paidOn:'2035-04-02'});
    expect((await pay()).status).toBe(200);expect((await pay()).status).toBe(409);
    for(const type of ['handover','settlement']){
      const pdf=await call(settlementPdf,new Request(`http://localhost/api/settlements?id=${row.id}&type=${type}`));
      expect(pdf.headers.get('content-type')).toBe('application/pdf');expect((await pdf.text()).startsWith('%PDF-')).toBe(true);
    }
    }finally{vi.useRealTimers();vi.unstubAllEnvs()}
  });

  it('reconciles provider invoices to employee payroll with independent review and private task files',async()=>{
    vi.stubEnv('DOCUMENT_KEY_HEX','11'.repeat(32));
    try{
    const {POST:invoice,GET:listInvoices}=await import('../src/app/api/contractors/invoices/route');
    const {default:PDFDocument}=await import('pdfkit');
    const pdf=()=>new Promise<Buffer>(resolve=>{const doc=new PDFDocument();const chunks:Buffer[]=[];doc.on('data',(c:Buffer)=>chunks.push(c));doc.on('end',()=>resolve(Buffer.concat(chunks)));doc.text('Test attachment');doc.end()});
    const provider=await shared.db.contractor.create({data:{companyId:'c',name:'Provider',licenseNo:'LIC-1'}});
    await shared.db.employee.update({where:{id:'e'},data:{employmentType:'CONTRACT',dateOfLeaving:null}});
    const worker=await shared.db.contractorWorker.create({data:{contractorId:provider.id,date:new Date('2025-06-01'),employeeId:'e',name:'First Last'}});
    const handle=async(d:object)=>call(invoice,post('/api/contractors/invoices',d));
    const create=()=>handle({action:'create',contractorId:provider.id,month:'2025-06',number:'INV-1',date:'2025-06-10',taxable:1600,gst:0});
    expect((await create()).status).toBe(200);
    expect((await create()).status).toBe(409);
    const row=await shared.db.supplierInvoice.findFirstOrThrow({where:{contractorId:provider.id}});
    const review=(approve:boolean)=>handle({action:'review',id:row.id,approve,note:'Checked test data'});
    expect((await review(true)).status).toBe(403);
    shared.sub='invoice-admin';
    expect((await review(true)).status).toBe(409);
    const run=await shared.db.payrollRun.create({data:{companyId:'c',month:'2025-06',status:'LOCKED',processedById:'u',approvedById:'u',approvedAt:new Date('2025-07-02'),paidAt:new Date('2025-07-03'),paymentReference:'NEFT-90'}});
    const slip=await shared.db.payslip.create({data:{payrollRunId:run.id,employeeId:'e',workedDays:1,paidDays:1,lopDays:0,grossEarnings:1600,totalDeductions:0,netPay:1600,componentsJson:{cost:{employerCost:150},lines:[{code:'BASIC',name:'Basic',type:'EARNING',amount:1600}]} as never}});
    console.log('DBG',await shared.db.contractorWorker.count({where:{contractorId:provider.id}}),await shared.db.payslip.count({where:{employeeId:'e'}}),await shared.db.supplierInvoice.findFirstOrThrow({where:{id:row.id}}).then(r=>r.month.toISOString()));
    expect((await review(true)).status).toBe(200);
    const reconciliation=await shared.db.invoiceReconciliation.findFirstOrThrow({where:{invoiceId:row.id}});
    expect(reconciliation).toMatchObject({workerId:worker.id,payslipId:slip.id,employeeId:'e'});
    expect(Number(reconciliation.grossPaid)).toBe(1600);expect(Number(reconciliation.employerCost)).toBe(150);
    expect((await handle({action:'pay',id:row.id,reference:'NEFT-INV-1',paidOn:'2025-05-01'})).status).toBe(400);
    expect((await handle({action:'pay',id:row.id,reference:'NEFT-INV-1',paidOn:'2025-07-05'})).status).toBe(200);
    expect((await handle({action:'pay',id:row.id,reference:'NEFT-INV-1',paidOn:'2025-07-05'})).status).toBe(409);
    const listed=await (await call(listInvoices,new Request('http://localhost/api/contractors/invoices?month=2025-06'))).json();
    expect(listed.invoices[0].reconciled).toHaveLength(1);
    const {GET:pdfRoute}=await import('../src/app/api/contractors/invoices/pdf/route');
    expect((await call(pdfRoute,new Request(`http://localhost/api/contractors/invoices/pdf?id=${row.id}`))).status).toBe(200);
    // Private task attachment: ciphertext only, tenant-scoped key, verified signature.
    const {POST:upload,GET:download}=await import('../src/app/api/tasks/files/route');
    const hr=await shared.db.user.create({data:{companyId:'c',role:'HR',email:'hr-files@sample.test',passwordHash:'unused'}});
    const task=await shared.db.hRTask.create({data:{companyId:'c',title:'Handover',assignedTo:hr.id,createdBy:'u',due:new Date('2040-06-30'),priority:'High'}});
    const uploadPdf=async(data:Buffer)=>{const form=new FormData();form.set('taskId',task.id);form.set('file',new File([new Uint8Array(data)],'note.pdf',{type:'application/pdf'}));return call(upload,new Request('http://localhost/api/tasks/files',{method:'POST',body:form}))};
    expect((await uploadPdf(Buffer.from('not a pdf'))).status).toBe(400);
    expect((await uploadPdf(await pdf())).status).toBe(201);
    const stored=await shared.db.taskAttachment.findFirstOrThrow({where:{taskId:task.id}});
    expect(stored.encrypted.subarray(0,4).toString()).not.toBe('%PDF');expect(stored.size).toBeGreaterThan(0);
    const file=await call(download,new Request(`http://localhost/api/tasks/files?taskId=${task.id}&id=${stored.id}`));
    expect(file.status).toBe(200);
    expect(Buffer.from(await file.arrayBuffer()).subarray(0,4).toString()).toBe('%PDF');
    shared.sub=hr.id;shared.role='HR';
    expect((await call(download,new Request(`http://localhost/api/tasks/files?taskId=${task.id}&id=${stored.id}`))).status).toBe(200);
    const other=await shared.db.hRTask.create({data:{companyId:'c',title:'Other',assignedTo:'nobody',createdBy:'u',due:new Date('2040-06-30'),priority:'High'}});
    expect((await call(download,new Request(`http://localhost/api/tasks/files?taskId=${other.id}&id=${stored.id}`))).status).toBe(404);
    }finally{vi.unstubAllEnvs()}
  });

  it("limits a burst of concurrent wrong-password attempts", async () => {
    const requests = Array.from({ length: 15 }, () => call(login, post("/api/auth/login", { email: "missing@example.test", password: "wrong" })));
    const responses = await Promise.all(requests);
    expect(responses.filter((r) => r.status === 401).length).toBeLessThanOrEqual(10);
    expect(responses.some((r) => r.status === 429 || r.status === 409)).toBe(true);
  }, 120_000);
});
