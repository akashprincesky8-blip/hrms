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
 * Employee lifecycle rules against a real embedded PostgreSQL: who may exit
 * and rehire, the last working day, settlements blocking a rehire, reporting
 * loops, the default list, audit values, statutory formats and department
 * structure. Auth is mocked at the session boundary.
 */

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "admin-user", employeeId: "admin-emp" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "admin@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "Tester", tokenVersion: 0 }),
  getPunchSession: async () => ({ sub: shared.sub, loginMethod: "password" }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listEmployees, POST as createEmployee } from "../src/app/api/employees/route";
import { PATCH as updateEmployee, DELETE as exitEmployee } from "../src/app/api/employees/[id]/route";
import { POST as createOrg, PATCH as updateOrg } from "../src/app/api/departments/route";
import { getCompanySettings } from "../src/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const patch = (id: string, data: unknown) => updateEmployee(send("PATCH", `/api/employees/${id}`, data), ctx(id));
const exit = (id: string, data?: unknown) => exitEmployee(send("DELETE", `/api/employees/${id}`, data), ctx(id));
const list = (query = "") => listEmployees(send("GET", `/api/employees${query}`), undefined);
const create = (data: Record<string, unknown>) => createEmployee(send("POST", "/api/employees", { lastName: "Test", dateOfJoining: "2020-01-01", createLogin: false, ...data }), undefined);
const iso = (date: Date | null | undefined) => date ? date.toISOString().slice(0, 10) : null;

let seq = 0;
async function person(data: Record<string, unknown> = {}, login = false) {
  const n = ++seq;
  const user = login ? await shared.db.user.create({ data: { companyId: "c", email: `p${n}@example.test`, passwordHash: "x", role: "EMPLOYEE" } }) : null;
  return shared.db.employee.create({ data: { companyId: "c", firstName: `P${n}`, lastName: "X", employeeCode: `P${n}`, email: `p${n}@example.test`, dateOfJoining: new Date("2020-01-01"), userId: user?.id, ...data } });
}

describe("employee lifecycle", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  let today: Date;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-lifecycle-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now()), ('other','Other','O',now());
      INSERT INTO "User" (id,"companyId",email,"passwordHash",role,"updatedAt") VALUES ('admin-user','c','admin@example.test','x','ADMIN',now()), ('admin-2','c','admin2@example.test','x','ADMIN',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt","userId") VALUES ('admin-emp','c','ADM','Ad','Min','admin@example.test','2019-01-01',now(),'admin-user');
      INSERT INTO "Department" (id,"companyId",name,code) VALUES ('foreign-dept','other','Theirs','T');
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES ('foreign-emp','other','F1','For','Eign','f@example.test','2020-01-01',now());`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    today = dateOnlyInTimeZone(new Date(), (await getCompanySettings("c")).timezone);
  }, 120_000);

  beforeEach(() => { shared.role = "ADMIN"; shared.sub = "admin-user"; shared.employeeId = "admin-emp"; });
  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("keeps exit and rehire through PATCH to administrators, with the DELETE checks", async () => {
    const worker = await person({}, true);
    shared.role = "HR"; shared.sub = "hr-user"; shared.employeeId = "hr-emp";
    expect((await patch(worker.id, { status: "EXITED" })).status).toBe(403);
    expect((await patch(worker.id, { dateOfLeaving: "2024-01-01" })).status).toBe(403);
    expect((await shared.db.employee.findUniqueOrThrow({ where: { id: worker.id } })).status).toBe("ACTIVE");
    expect((await patch(worker.id, { status: "ON_LEAVE" })).status).toBe(200);

    shared.role = "ADMIN"; shared.sub = "admin-user"; shared.employeeId = "admin-emp";
    expect((await patch("admin-emp", { status: "EXITED" })).status).toBe(403); // own record
    expect((await patch(worker.id, { status: "EXITED", dateOfLeaving: iso(addCalendarDays(today, 1)) })).status).toBe(400);
    const before = await shared.db.user.findUniqueOrThrow({ where: { id: worker.userId! } });
    expect((await patch(worker.id, { status: "EXITED" })).status).toBe(200);
    const exited = await shared.db.employee.findUniqueOrThrow({ where: { id: worker.id }, include: { user: true } });
    expect(exited.status).toBe("EXITED");
    expect(iso(exited.dateOfLeaving)).toBe(iso(today));
    expect(exited.user!.isActive).toBe(false);
    expect(exited.user!.tokenVersion).toBe(before.tokenVersion + 1);
    expect(await shared.db.auditLog.count({ where: { entityId: worker.id, action: "EMPLOYEE_EXITED" } })).toBe(1);

    shared.role = "HR"; shared.sub = "hr-user"; shared.employeeId = "hr-emp";
    expect((await patch(worker.id, { status: "ACTIVE" })).status).toBe(403);
    shared.role = "ADMIN"; shared.sub = "admin-user"; shared.employeeId = "admin-emp";
    expect((await patch(worker.id, { status: "ACTIVE" })).status).toBe(200);
    const back = await shared.db.employee.findUniqueOrThrow({ where: { id: worker.id }, include: { user: true } });
    expect([back.status, back.dateOfLeaving, back.user!.isActive]).toEqual(["ACTIVE", null, true]);
    expect(await shared.db.auditLog.count({ where: { entityId: worker.id, action: "EMPLOYEE_REHIRED" } })).toBe(1);
  });

  it("records the chosen last working day on DELETE and keeps the body optional", async () => {
    const a = await person({ dateOfJoining: new Date("2023-05-10") });
    expect((await exit(a.id, { lastWorkingDay: iso(addCalendarDays(today, 1)) })).status).toBe(400);
    expect((await exit(a.id, { lastWorkingDay: "2023-05-09" })).status).toBe(400);
    expect((await exit(a.id, { lastWorkingDay: "31-12-2024" })).status).toBe(400);
    expect((await exit(a.id, { lastWorkingDay: "2024-03-15" })).status).toBe(200);
    expect(iso((await shared.db.employee.findUniqueOrThrow({ where: { id: a.id } })).dateOfLeaving)).toBe("2024-03-15");
    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { entityId: a.id, action: "EMPLOYEE_EXITED" } });
    expect(audit.metaJson).toMatchObject({ lastWorkingDay: "2024-03-15" });

    const b = await person();
    expect((await exit(b.id)).status).toBe(200);
    expect(iso((await shared.db.employee.findUniqueOrThrow({ where: { id: b.id } })).dateOfLeaving)).toBe(iso(today));
    shared.role = "HR";
    expect((await exit((await person()).id)).status).toBe(403);
  });

  it("runs the exit cleanup on a direct exit (PATCH and DELETE): leave after the last day is cancelled", async () => {
    const type = await shared.db.leaveType.create({ data: { companyId: "c", name: "Casual", code: `CL${++seq}` } });
    const later = addCalendarDays(today, 5);
    const leaveFor = (employeeId: string) => shared.db.leaveRequest.create({ data: { employeeId, leaveTypeId: type.id, startDate: later, endDate: later, days: 1, reason: "Trip", status: "PENDING" } });
    const viaPatch = await person();
    const patchLeave = await leaveFor(viaPatch.id);
    expect((await patch(viaPatch.id, { status: "EXITED" })).status).toBe(200);
    const viaDelete = await person();
    const deleteLeave = await leaveFor(viaDelete.id);
    expect((await exit(viaDelete.id)).status).toBe(200);
    for (const id of [patchLeave.id, deleteLeave.id]) {
      expect((await shared.db.leaveRequest.findUniqueOrThrow({ where: { id } })).status).toBe("CANCELLED");
      expect(await shared.db.auditLog.count({ where: { entityId: id, action: "LEAVE_CANCELLED_ON_EXIT" } })).toBe(1);
    }
  });

  it("refuses a rehire while a settlement is pending or approved", async () => {
    const leaver = await person();
    expect((await exit(leaver.id, { lastWorkingDay: "2024-06-30" })).status).toBe(200);
    const settlement = await shared.db.exitCase.create({ data: { employeeId: leaver.id, lastDay: new Date("2024-06-30"), preparedBy: "hr", handover: {}, breakdown: {}, net: 1000 } });
    const pending = await patch(leaver.id, { status: "ACTIVE" });
    expect(pending.status).toBe(409);
    expect((await pending.json()).error).toMatch(/settlement/);
    expect((await patch(leaver.id, { dateOfLeaving: "2024-06-29" })).status).toBe(409);
    await shared.db.exitCase.update({ where: { id: settlement.id }, data: { status: "APPROVED" } });
    expect((await patch(leaver.id, { status: "ACTIVE" })).status).toBe(409);
    expect(iso((await shared.db.employee.findUniqueOrThrow({ where: { id: leaver.id } })).dateOfLeaving)).toBe("2024-06-30");
    await shared.db.exitCase.update({ where: { id: settlement.id }, data: { status: "CLOSED" } });
    expect((await patch(leaver.id, { status: "ACTIVE" })).status).toBe(200);
  });

  it("rejects reporting loops and exited managers", async () => {
    const top = await person();
    const middle = await person({ managerId: top.id });
    const bottom = await person({ managerId: middle.id });
    expect((await patch(top.id, { managerId: top.id })).status).toBe(400);
    const loop = await patch(top.id, { managerId: bottom.id });
    expect(loop.status).toBe(400);
    expect((await loop.json()).error).toMatch(/loop/);
    expect((await patch(top.id, { managerId: middle.id })).status).toBe(400);
    expect((await patch(top.id, { managerId: "foreign-emp" })).status).toBe(400);

    const gone = await person({ status: "EXITED", dateOfLeaving: new Date("2024-01-01") });
    expect((await patch(bottom.id, { managerId: gone.id })).status).toBe(400);
    expect((await create({ firstName: "New", email: "new-mgr@example.test", employeeCode: "NEWMGR", managerId: gone.id })).status).toBe(400);

    const other = await person();
    expect((await patch(bottom.id, { managerId: other.id })).status).toBe(200);
    expect((await patch(top.id, { managerId: other.id })).status).toBe(200);
    expect((await patch(bottom.id, { managerId: null })).status).toBe(200);
  });

  it("lists current staff by default and offers every current employee as a manager", async () => {
    const gone = await person({ status: "EXITED", dateOfLeaving: new Date("2024-01-01") });
    const current = await person({ baseSalary: 50000, panNumber: "ABCDE1234F" });
    const ids = async (query: string) => ((await (await list(query)).json()).employees as { id: string }[]).map((e) => e.id);
    expect(await ids("?pageSize=200")).toContain(current.id);
    expect(await ids("?pageSize=200")).not.toContain(gone.id);
    expect(await ids("?status=EXITED&pageSize=200")).toContain(gone.id);
    expect(await ids("?status=ALL&pageSize=200")).toEqual(expect.arrayContaining([gone.id, current.id]));
    expect((await list("?status=GONE")).status).toBe(400);

    const options = await (await list("?view=options")).json();
    const optionIds = options.employees.map((e: { id: string }) => e.id);
    expect(optionIds).toContain(current.id);
    expect(optionIds).not.toContain(gone.id);
    expect(optionIds).not.toContain("foreign-emp");
    expect(Object.keys(options.employees[0]).sort()).toEqual(["employeeCode", "firstName", "id", "lastName"]);
    expect(JSON.stringify(options)).not.toMatch(/50000|ABCDE1234F/);
    shared.role = "MANAGER";
    expect((await list("?view=options")).status).toBe(403);
  });

  it("audits changed values but never raw bank, statutory or salary values", async () => {
    const worker = await person({ phone: "111", bankAccount: "000011112222" });
    expect((await patch(worker.id, { phone: "222", firstName: worker.firstName, bankAccount: "999988887777", baseSalary: 45678 })).status).toBe(200);
    const row = await shared.db.auditLog.findFirstOrThrow({ where: { entityId: worker.id, action: "EMPLOYEE_UPDATED" } });
    const meta = row.metaJson as { fields: string[]; changes: Record<string, Record<string, unknown>> };
    expect(meta.fields.sort()).toEqual(["bankAccount", "baseSalary", "phone"]);
    expect(meta.changes.phone).toEqual({ before: "111", after: "222" });
    expect(meta.changes.bankAccount).toEqual({ changed: true, before: "****2222", after: "****7777" });
    expect(meta.changes.baseSalary).toEqual({ changed: true });
    expect(JSON.stringify(meta)).not.toMatch(/000011112222|999988887777|45678/);

    const created = await create({ firstName: "Aud", email: "aud@example.test", employeeCode: "aud1", panNumber: "abcde1234z", bankAccount: "55556666", baseSalary: 30000 });
    expect(created.status).toBe(201);
    const { employee } = await created.json();
    expect(employee.panNumber).toBe("ABCDE1234Z");
    const createdAudit = await shared.db.auditLog.findFirstOrThrow({ where: { entityId: employee.id, action: "EMPLOYEE_CREATED" } });
    expect(createdAudit.metaJson).toMatchObject({ employeeCode: "AUD1", name: "Aud Test", sensitiveFieldsSet: expect.arrayContaining(["panNumber", "bankAccount", "baseSalary"]) });
    expect(JSON.stringify(createdAudit.metaJson)).not.toMatch(/ABCDE1234Z|55556666|30000/);
  });

  it("validates PAN, IFSC and UAN formats and refuses a PAN or account used by another current employee", async () => {
    expect((await create({ firstName: "S", email: "s1@example.test", employeeCode: "S1", panNumber: "ABCD1234F" })).status).toBe(400);
    expect((await create({ firstName: "S", email: "s1@example.test", employeeCode: "S1", bankIfsc: "HDFC1234567" })).status).toBe(400);
    expect((await create({ firstName: "S", email: "s1@example.test", employeeCode: "S1", uanNumber: "12345678901" })).status).toBe(400);
    const ok = await create({ firstName: "S", email: "s1@example.test", employeeCode: "S1", panNumber: "PQRSX6789K", bankIfsc: "hdfc0001234", uanNumber: "123456789012", bankAccount: "777700001111" });
    expect(ok.status).toBe(201);
    expect((await ok.json()).employee.bankIfsc).toBe("HDFC0001234");
    expect((await create({ firstName: "E", email: "s2@example.test", employeeCode: "S2", panNumber: "", bankIfsc: "", uanNumber: "" })).status).toBe(201);

    const dupPan = await create({ firstName: "D", email: "s3@example.test", employeeCode: "S3", panNumber: "pqrsx6789k" });
    expect(dupPan.status).toBe(409);
    expect((await dupPan.json()).error).toMatch(/PAN.*S1/);
    expect((await create({ firstName: "D", email: "s3@example.test", employeeCode: "S3", bankAccount: "777700001111" })).status).toBe(409);
    const other = await person();
    expect((await patch(other.id, { panNumber: "PQRSX6789K" })).status).toBe(409);
    expect((await patch(other.id, { bankIfsc: "BAD" })).status).toBe(400);
    expect((await patch(other.id, { panNumber: "LMNOP1111Q", uanNumber: "" })).status).toBe(200);

    // An exited employee's numbers may be reused (e.g. a rehire under a new code).
    await person({ status: "EXITED", panNumber: "ZZZZZ9999Z", dateOfLeaving: new Date("2024-01-01") });
    expect((await create({ firstName: "R", email: "s4@example.test", employeeCode: "S4", panNumber: "ZZZZZ9999Z" })).status).toBe(201);
  });

  it("sets department parent and head within the company and refuses loops", async () => {
    const head = await person();
    const gone = await person({ status: "EXITED", dateOfLeaving: new Date("2024-01-01") });
    const org = (data: Record<string, unknown>) => createOrg(send("POST", "/api/departments", { kind: "DEPARTMENT", ...data }), undefined);
    const edit = (data: Record<string, unknown>) => updateOrg(send("PATCH", "/api/departments", { kind: "DEPARTMENT", ...data }), undefined);
    const root = (await (await org({ name: "Plant", code: "PLT", headEmployeeId: head.id })).json()).department;
    expect(root.headEmployeeId).toBe(head.id);
    const child = (await (await org({ name: "Maintenance", code: "MNT", parentDepartmentId: root.id })).json()).department;
    expect(child.parentDepartmentId).toBe(root.id);
    const grandchild = (await (await org({ name: "Electrical", code: "ELE", parentDepartmentId: child.id })).json()).department;

    expect((await org({ name: "X", code: "X1", parentDepartmentId: "foreign-dept" })).status).toBe(400);
    expect((await org({ name: "X", code: "X2", headEmployeeId: gone.id })).status).toBe(400);
    expect((await org({ name: "X", code: "X3", headEmployeeId: "foreign-emp" })).status).toBe(400);
    expect((await edit({ id: root.id, name: "Plant", parentDepartmentId: grandchild.id })).status).toBe(400);
    expect((await edit({ id: root.id, name: "Plant", parentDepartmentId: root.id })).status).toBe(400);
    expect((await shared.db.department.findUniqueOrThrow({ where: { id: root.id } })).parentDepartmentId).toBeNull();

    expect((await edit({ id: grandchild.id, name: "Electrical", parentDepartmentId: root.id, headEmployeeId: head.id })).status).toBe(200);
    expect(await shared.db.department.findUniqueOrThrow({ where: { id: grandchild.id } })).toMatchObject({ parentDepartmentId: root.id, headEmployeeId: head.id });
    expect((await edit({ id: grandchild.id, name: "Electrical", parentDepartmentId: null, headEmployeeId: null })).status).toBe(200);
    expect(await shared.db.department.findUniqueOrThrow({ where: { id: grandchild.id } })).toMatchObject({ parentDepartmentId: null, headEmployeeId: null });
  });
});
