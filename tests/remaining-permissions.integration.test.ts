import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * The last six catalogue permissions are enforced: attendance.verify (department
 * sign-off), attendance.unlock, attendance.devices.manage (device registry),
 * gate.passes.request / gate.passes.approve (employee gate passes) and
 * audit.view. For each: the defaults keep today's behaviour, and a company
 * override (RolePermission row) takes effect. Real embedded PostgreSQL with
 * every migration; auth is mocked at the session boundary.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import "../src/lib/handlers/attendance-lock";
import { GET as lockView, POST as lockAct } from "../src/app/api/attendance/lock/route";
import { GET as listDevices, POST as postDevice } from "../src/app/api/punch-devices/route";
import { GET as fieldView, POST as fieldAct } from "../src/app/api/field/route";
import { GET as auditView } from "../src/app/api/audit/route";
import { dateOnlyInTimeZone } from "../src/lib/utils";
import { UNENFORCED_PERMISSIONS } from "../src/lib/permission-enforcement";

type Who = { sub: string; role: string; employeeId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const HEAD: Who = { sub: "u-head", role: "EMPLOYEE", employeeId: "e-head" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-p1" };

const send = (method: string, path: string, data?: unknown) =>
  new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
type Handler = (req: Request, context: unknown) => Promise<Response>;
async function as(who: Who, handler: Handler, method: string, path: string, data?: unknown) {
  shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId;
  const res = await handler(send(method, path, data), undefined);
  return { status: res.status, body: await res.json().catch(() => null) };
}

describe("remaining permissions (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  const override = (role: string, permission: string, scope: string) =>
    db.rolePermission.create({ data: { companyId: "c", role: role as never, permission, scope: scope as never } });
  const clear = (permission: string) => db.rolePermission.deleteMany({ where: { companyId: "c", permission } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-remaining-perms-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    const client = pg.getPgClient();
    await client.connect();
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
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-head", "EMPLOYEE"), user("u-emp", "EMPLOYEE")] });
    await db.department.createMany({ data: [{ id: "d-prod", companyId: "c", name: "Production", code: "PROD", headEmployeeId: "e-head" }, { id: "d-qa", companyId: "c", name: "Quality", code: "QA" }] });
    const employee = (id: string, userId: string | null, departmentId: string | null, locationId: string | null, managerId: string | null = null) =>
      ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), userId, departmentId, locationId, managerId });
    await db.employee.create({ data: employee("e-mgr", "u-mgr", "d-qa", "plant-a") });
    await db.employee.createMany({ data: [
      employee("e-head", "u-head", "d-prod", "plant-a"), employee("e-p1", "u-emp", "d-prod", "plant-a"), employee("e-q1", null, "d-qa", "plant-a", "e-mgr"),
      employee("e-hr", "u-hr", null, "plant-a"),
    ] });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("leaves no catalogue key marked as not enforced", () => {
    expect([...UNENFORCED_PERMISSIONS]).toEqual([]);
  });

  it("attendance.verify: defaults keep head / manager / HR sign-off; an override takes it away", async () => {
    await db.attendancePeriod.create({ data: { id: "p-jan", companyId: "c", month: "2025-01", locationId: null, status: "HR_PREPARED", preparedById: "u-hr", preparedAt: new Date(), verificationsJson: [] } });
    const verify = (who: Who, departmentId: string | null, note?: string) => as(who, lockAct, "POST", "/api/attendance/lock", { action: "verify", month: "2025-01", departmentId, note });

    // A plain employee who heads nothing still cannot sign (default NONE).
    expect((await verify(EMP, "d-prod")).status).toBe(403);

    // Revoking the manager's attendance.verify stops team sign-off and hides the screen.
    await override("MANAGER", "attendance.verify", "NONE");
    expect((await verify(MGR, "d-qa")).status).toBe(403);
    expect((await as(MGR, lockView, "GET", "/api/attendance/lock?month=2025-01")).status).toBe(403);
    // Revoking HR's stops signing on behalf (HR still runs the lock workflow).
    await override("HR", "attendance.verify", "NONE");
    const hrView = await as(HR, lockView, "GET", "/api/attendance/lock?month=2025-01");
    expect(hrView.status).toBe(200);
    expect(hrView.body.departments.find((dept: { id: string | null }) => dept.id === null).canVerify).toBe(false);
    expect((await verify(HR, null, "Signed by HR for staff without a department")).status).toBe(403);
    expect(await db.auditLog.count({ where: { action: "ACCESS_DENIED", metaJson: { path: ["permission"], equals: "attendance.verify" } } })).toBeGreaterThan(0);
    // A department head signs their own department whatever the role grants say.
    await override("EMPLOYEE", "attendance.verify", "NONE");
    expect((await verify(HEAD, "d-prod")).status).toBe(200);

    // Back to the defaults: manager and HR sign as before.
    await clear("attendance.verify");
    expect((await as(MGR, lockView, "GET", "/api/attendance/lock?month=2025-01")).body.departments.map((dept: { id: string; canVerify: boolean }) => [dept.id, dept.canVerify])).toEqual([["d-qa", true]]);
    expect((await verify(MGR, "d-qa")).status).toBe(200);
    expect((await verify(HR, null, "Signed by HR for staff without a department")).status).toBe(200);
    expect((await db.attendancePeriod.findUniqueOrThrow({ where: { id: "p-jan" } })).status).toBe("DEPT_VERIFIED");
  });

  it("attendance.unlock: HR requests an unlock by default; revoking it refuses the request", async () => {
    await db.attendancePeriod.create({ data: { id: "p-dec", companyId: "c", month: "2024-12", locationId: null, status: "LOCKED", lockedById: "u-admin", lockedAt: new Date(), verificationsJson: [] } });
    const unlock = (who: Who) => as(who, lockAct, "POST", "/api/attendance/lock", { action: "request-unlock", month: "2024-12", reason: "Night shift punches were missed" });

    expect((await unlock(MGR)).status).toBe(403); // default NONE for managers, as before
    await override("HR", "attendance.unlock", "NONE");
    expect((await as(HR, lockView, "GET", "/api/attendance/lock?month=2024-12")).body.can.requestUnlock).toBe(false);
    expect((await unlock(HR)).status).toBe(403);
    expect((await db.attendancePeriod.findUniqueOrThrow({ where: { id: "p-dec" } })).approvalRequestId).toBeNull();
    // A plant-level grant cannot unlock the whole-company period.
    await clear("attendance.unlock");
    await override("HR", "attendance.unlock", "PLANT");
    expect((await unlock(HR)).status).toBe(403);

    await clear("attendance.unlock");
    expect((await as(HR, lockView, "GET", "/api/attendance/lock?month=2024-12")).body.can.requestUnlock).toBe(true);
    const ok = await unlock(HR);
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect((await db.attendancePeriod.findUniqueOrThrow({ where: { id: "p-dec" } })).approvalRequestId).toBe(ok.body.approval.id);
    expect((await db.approvalRequest.findUniqueOrThrow({ where: { id: ok.body.approval.id } })).module).toBe("ATTENDANCE_UNLOCK");
  });

  it("attendance.devices.manage: ADMIN/HR list and ADMIN registers by default; overrides narrow or revoke", async () => {
    expect((await as(EMP, listDevices, "GET", "/api/punch-devices")).status).toBe(403);
    expect((await as(MGR, listDevices, "GET", "/api/punch-devices")).status).toBe(403);
    const a = await as(ADMIN, postDevice, "POST", "/api/punch-devices", { action: "create", label: "Gate A", code: "gate-a", locationId: "plant-a" });
    expect(a.status).toBe(200);
    expect((await as(ADMIN, postDevice, "POST", "/api/punch-devices", { action: "create", label: "Gate B", code: "gate-b", locationId: "plant-b" })).status).toBe(200);
    // Registering stays ADMIN-only, as before (the catalogue default would let HR).
    expect((await as(HR, postDevice, "POST", "/api/punch-devices", { action: "create", label: "Gate C", code: "gate-c" })).status).toBe(403);
    const all = await as(HR, listDevices, "GET", "/api/punch-devices");
    expect(all.status).toBe(200);
    expect(all.body.rows.map((r: { code: string }) => r.code).sort()).toEqual(["gate-a", "gate-b"]);

    // PLANT grant: HR (based at Plant A) sees Plant A's devices only.
    await override("HR", "attendance.devices.manage", "PLANT");
    expect((await as(HR, listDevices, "GET", "/api/punch-devices")).body.rows.map((r: { code: string }) => r.code)).toEqual(["gate-a"]);
    await clear("attendance.devices.manage");
    await override("HR", "attendance.devices.manage", "NONE");
    expect((await as(HR, listDevices, "GET", "/api/punch-devices")).status).toBe(403);
    await override("ADMIN", "attendance.devices.manage", "NONE");
    expect((await as(ADMIN, postDevice, "POST", "/api/punch-devices", { action: "rotate", id: a.body.id })).status).toBe(403);
    expect((await as(ADMIN, listDevices, "GET", "/api/punch-devices")).status).toBe(403);
    await clear("attendance.devices.manage");
    expect((await as(ADMIN, postDevice, "POST", "/api/punch-devices", { action: "rotate", id: a.body.id })).status).toBe(200);
  });

  it("gate.passes.request / gate.passes.approve: defaults as before, overrides take effect", async () => {
    const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
    await db.attendanceRecord.create({ data: { companyId: "c", employeeId: "e-p1", date: today, checkInAt: new Date(Date.now() - 2 * 3600_000), status: "PRESENT" } });
    const expected = new Date(Date.now() + 2 * 3600_000).toISOString();
    const request = () => as(EMP, fieldAct, "POST", "/api/field", { action: "request", kind: "Personal", reason: "Bank visit", destination: "Bank", expected });
    const review = (who: Who, id: string) => as(who, fieldAct, "POST", "/api/field", { action: "review", id, decision: "PAID", note: "ok" });
    const month = today.toISOString().slice(0, 7);

    // Request: every employee login by default; revoking it refuses.
    const first = await request();
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    await override("EMPLOYEE", "gate.passes.request", "NONE");
    expect((await request()).status).toBe(403);
    expect((await as(EMP, fieldView, "GET", `/api/field?month=${month}`)).body.canRequest).toBe(false);
    await clear("gate.passes.request");
    expect((await as(EMP, fieldView, "GET", `/api/field?month=${month}`)).body.canRequest).toBe(true);

    // Approve: managers do not review by default (as before); revoking HR's refuses HR.
    expect((await review(MGR, first.body.id)).status).toBe(403);
    expect((await as(MGR, fieldView, "GET", `/api/field?month=${month}`)).body).toMatchObject({ canReview: false, passes: [] });
    await override("HR", "gate.passes.approve", "NONE");
    expect((await review(HR, first.body.id)).status).toBe(403);
    expect((await as(HR, fieldView, "GET", `/api/field?month=${month}`)).body.canReview).toBe(false);
    await clear("gate.passes.approve");
    expect((await as(HR, fieldView, "GET", `/api/field?month=${month}`)).body.canReview).toBe(true);
    // Granting managers COMPANY lets them see and review passes.
    await override("MANAGER", "gate.passes.approve", "COMPANY");
    const mgrView = await as(MGR, fieldView, "GET", `/api/field?month=${month}`);
    expect(mgrView.body.canReview).toBe(true);
    expect(mgrView.body.passes.map((p: { id: string }) => p.id)).toContain(first.body.id);
    expect((await review(MGR, first.body.id)).status).toBe(200);
    expect((await db.gatePass.findUniqueOrThrow({ where: { id: first.body.id } })).reviewer).toBe("u-mgr");
    await clear("gate.passes.approve");

    // Defaults again: the employee withdraws the pass and raises another, which HR reviews.
    expect((await as(EMP, fieldAct, "POST", "/api/field", { action: "cancel", id: first.body.id })).status).toBe(200);
    const second = await request();
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect((await review(MGR, second.body.id)).status).toBe(403);
    expect((await review(HR, second.body.id)).status).toBe(200);
    expect((await db.gatePass.findUniqueOrThrow({ where: { id: second.body.id } })).reviewer).toBe("u-hr");
    await clear("gate.passes.approve");
  });

  it("audit.view: ADMIN only by default; a grant opens it to HR and a revoke closes it for ADMIN", async () => {
    expect((await as(ADMIN, auditView, "GET", "/api/audit")).status).toBe(200);
    expect((await as(HR, auditView, "GET", "/api/audit")).status).toBe(403);
    expect((await as(MGR, auditView, "GET", "/api/audit")).status).toBe(403);
    await override("HR", "audit.view", "COMPANY");
    const hr = await as(HR, auditView, "GET", "/api/audit");
    expect(hr.status).toBe(200);
    expect(hr.body.logs.length).toBeGreaterThan(0);
    await override("ADMIN", "audit.view", "NONE");
    expect((await as(ADMIN, auditView, "GET", "/api/audit")).status).toBe(403);
    await clear("audit.view");
    expect((await as(ADMIN, auditView, "GET", "/api/audit")).status).toBe(200);
  });
});
