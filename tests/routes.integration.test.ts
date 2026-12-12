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
import { GET as getLeave, POST as applyLeave } from "../src/app/api/leave/route";
import { POST as login } from "../src/app/api/auth/login/route";
import { GET as getShifts, POST as createShift } from "../src/app/api/shifts/route";
import { POST as createOrg } from "../src/app/api/departments/route";
import { GET as getAttendance } from "../src/app/api/attendance/route";
import { GET as getRegularizations, PATCH as reviewRegularization, POST as requestRegularization } from "../src/app/api/attendance/regularize/route";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";
import { POST as checkIn } from "../src/app/api/attendance/check-in/route";
import { POST as checkOut } from "../src/app/api/attendance/check-out/route";
import { POST as runPayroll } from "../src/app/api/payroll/run/route";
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
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES ('e','c','E','First','Last','e@example.test','2020-01-01',now());
      INSERT INTO "LeaveType" (id,"companyId",name,code,"annualQuota") VALUES ('lt','c','Annual','AL',30);
      INSERT INTO "LeaveBalance" (id,"employeeId","leaveTypeId",year,entitled) VALUES ('lb','e','lt',2030,30);`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 120_000);

  beforeEach(() => { shared.role = "ADMIN"; });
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
      await shared.db.attendanceRecord.create({ data: { id: "overnight", employeeId: "e", companyId: "c", date: addCalendarDays(day, -1), checkInAt: new Date(), status: "PRESENT" } });
      const overnight = await call(getAttendance, new Request("http://localhost/api/attendance?month=2020-01"));
      expect((await overnight.json()).openRecord.id).toBe("overnight");
      await shared.db.attendanceRecord.create({ data: { id: "own-punch", employeeId: "e", companyId: "c", date: day, checkInAt: new Date(), status: "PRESENT" } });
      const second = await call(getAttendance, new Request("http://localhost/api/attendance?month=2020-01"));
      const own = await second.json();
      expect(own.todayRecord.id).toBe("own-punch");
      expect(own.openRecord.id).toBe("own-punch");
    } finally {
      await shared.db.attendanceRecord.deleteMany({ where: { id: { in: ["other-punch", "own-punch", "overnight"] } } });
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

  it("limits a burst of concurrent wrong-password attempts", async () => {
    const requests = Array.from({ length: 15 }, () => call(login, post("/api/auth/login", { email: "missing@example.test", password: "wrong" })));
    const responses = await Promise.all(requests);
    expect(responses.filter((r) => r.status === 401).length).toBeLessThanOrEqual(10);
    expect(responses.some((r) => r.status === 429 || r.status === 409)).toBe(true);
  }, 120_000);
});
