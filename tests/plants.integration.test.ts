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
 * Plant scoping, the plant master, per-user plant access and role permission
 * overrides against a real (embedded) Postgres. Auth is mocked at the
 * session boundary; `shared` picks the signed-in user for each call.
 */

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "Tester", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listEmployees } from "../src/app/api/employees/route";
import { GET as dashboard } from "../src/app/api/dashboard/route";
import { GET as reports } from "../src/app/api/reports/route";
import { GET as listLocations, POST as createLocation, PATCH as updateLocation, DELETE as deleteLocation } from "../src/app/api/locations/route";
import { GET as getAccess, PUT as putAccess } from "../src/app/api/users/plants/route";
import { GET as getPermissions, PUT as putPermissions } from "../src/app/api/permissions/route";
import { GET as listOrg, POST as createOrg, PATCH as updateOrg } from "../src/app/api/departments/route";
import { GET as getShifts, POST as shiftAction } from "../src/app/api/shifts/route";
import { permissionScope } from "../src/lib/permissions";
import { currentMonth, dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
const get = (path: string) => new Request(`http://localhost${path}`);
const call = (handler: (req: Request, context: unknown) => Promise<Response>, req: Request) => handler(req, undefined);

type Who = "admin" | "hr" | "mgr" | "emp" | "con" | "admin2";
const USERS: Record<Who, { sub: string; role: string; employeeId?: string; companyId: string }> = {
  admin: { sub: "u-admin", role: "ADMIN", companyId: "c" },
  hr: { sub: "u-hr", role: "HR", companyId: "c" },
  mgr: { sub: "u-mgr", role: "MANAGER", employeeId: "mgr", companyId: "c" },
  emp: { sub: "u-emp", role: "EMPLOYEE", employeeId: "a1", companyId: "c" },
  con: { sub: "u-con", role: "CONTRACTOR", companyId: "c" },
  admin2: { sub: "u-admin2", role: "ADMIN", companyId: "c2" },
};
const as = (who: Who) => Object.assign(shared, { employeeId: undefined }, USERS[who]);

describe("plants and permissions", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  const codes = async (res: Response) => ((await res.json()).employees as { employeeCode: string }[]).map((e) => e.employeeCode).sort();
  const limit = async (userId: string, locationIds: string[]) => {
    await shared.db.userPlantAccess.deleteMany({ where: { userId } });
    if (locationIds.length) await shared.db.userPlantAccess.createMany({ data: locationIds.map((locationId) => ({ userId, locationId })) });
  };

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-plants-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`
      INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now()),('c2','Other Co','C2',now());
      INSERT INTO "Location" (id,"companyId",name,code) VALUES ('L1','c','Plant A','PA'),('L2','c','Plant B','PB'),('X1','c2','Other Plant','PA');
      INSERT INTO "User" (id,email,"passwordHash",role,"companyId","updatedAt") VALUES
        ('u-admin','admin@example.test','x','ADMIN','c',now()),('u-hr','hr@example.test','x','HR','c',now()),
        ('u-mgr','mgr@example.test','x','MANAGER','c',now()),('u-emp','emp@example.test','x','EMPLOYEE','c',now()),
        ('u-con','con@example.test','x','CONTRACTOR','c',now()),('u-admin2','admin2@example.test','x','ADMIN','c2',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt","locationId","managerId","userId",status) VALUES
        ('mgr','c','M','Mona','Manager','m@example.test','2020-01-01',now(),'L1',NULL,'u-mgr','ACTIVE'),
        ('a1','c','A1','Asha','PlantA','a1@example.test','2020-01-01',now(),'L1','mgr','u-emp','ACTIVE'),
        ('b1','c','B1','Bala','PlantB','b1@example.test','2020-01-01',now(),'L2','mgr',NULL,'ACTIVE'),
        ('n1','c','N1','Nina','NoPlant','n1@example.test','2020-01-01',now(),NULL,NULL,NULL,'ACTIVE'),
        ('gone','c','X9','Ex','Employee','x9@example.test','2020-01-01',now(),'L1',NULL,NULL,'EXITED'),
        ('z1','c2','Z1','Zed','Other','z1@example.test','2020-01-01',now(),'X1',NULL,NULL,'ACTIVE');`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
  }, 120_000);

  beforeEach(async () => {
    as("admin");
    await shared.db.userPlantAccess.deleteMany({});
  });

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  describe("plant scoping", () => {
    it("limits the employees list and pick-list to the user's plants, intersected with the team", async () => {
      as("hr");
      expect(await codes(await call(listEmployees, get("/api/employees")))).toEqual(["A1", "B1", "M", "N1"]);
      await limit("u-hr", ["L1"]);
      expect(await codes(await call(listEmployees, get("/api/employees")))).toEqual(["A1", "M"]);
      expect(await codes(await call(listEmployees, get("/api/employees?status=ALL")))).toEqual(["A1", "M", "X9"]);
      expect(await codes(await call(listEmployees, get("/api/employees?view=options")))).toEqual(["A1", "M"]);
      const page = await (await call(listEmployees, get("/api/employees?q=Bala"))).json();
      expect(page.employees).toEqual([]);
      expect(page.pagination.total).toBe(0);

      as("mgr");
      expect(await codes(await call(listEmployees, get("/api/employees")))).toEqual(["A1", "B1", "M"]);
      await limit("u-mgr", ["L2"]);
      expect(await codes(await call(listEmployees, get("/api/employees")))).toEqual(["B1"]);
    });

    it("never limits administrators, even if rows exist for them", async () => {
      await limit("u-admin", ["L2"]);
      expect(await codes(await call(listEmployees, get("/api/employees")))).toEqual(["A1", "B1", "M", "N1"]);
      expect(await codes(await call(listEmployees, get("/api/employees?view=options")))).toEqual(["A1", "B1", "M", "N1"]);
    });

    it("fails closed when a user's only plant rows point outside the company", async () => {
      await limit("u-hr", ["X1"]);
      as("hr");
      expect(await codes(await call(listEmployees, get("/api/employees")))).toEqual([]);
    });

    it("counts only the user's plants on the dashboard", async () => {
      const today = dateOnlyInTimeZone(new Date(), "Asia/Kolkata");
      await shared.db.attendanceRecord.createMany({ data: [
        { employeeId: "a1", companyId: "c", date: today, checkInAt: new Date(), status: "PRESENT" },
        { employeeId: "b1", companyId: "c", date: today, checkInAt: new Date(), status: "LATE" },
        { employeeId: "z1", companyId: "c2", date: today, checkInAt: new Date(), status: "PRESENT" },
      ] });
      await shared.db.leaveType.create({ data: { id: "lt", companyId: "c", name: "Casual", code: "CL", annualQuota: 12 } });
      await shared.db.leaveRequest.create({ data: { id: "lr-b1", employeeId: "b1", leaveTypeId: "lt", startDate: new Date("2031-01-05"), endDate: new Date("2031-01-05"), days: 1, reason: "Family" } });
      try {
        as("hr");
        let body = await (await call(dashboard, get("/api/dashboard"))).json();
        expect(body.today.presentToday).toBe(2);
        expect(body.today.lateToday).toBe(1);
        expect(body.pendingApprovals).toBe(1);
        expect(body.plantLimited).toBe(false);
        await limit("u-hr", ["L1"]);
        body = await (await call(dashboard, get("/api/dashboard"))).json();
        expect(body.today.presentToday).toBe(1);
        expect(body.today.lateToday).toBe(0);
        expect(body.pendingApprovals).toBe(0);
        expect(body.plantLimited).toBe(true);

        as("mgr");
        body = await (await call(dashboard, get("/api/dashboard"))).json();
        expect(body.today.presentToday).toBe(2);
        await limit("u-mgr", ["L1"]);
        body = await (await call(dashboard, get("/api/dashboard"))).json();
        expect(body.today.presentToday).toBe(1);
        expect(body.pendingApprovals).toBe(0);

        // Self-only views are not plant-limited.
        await limit("u-emp", ["L2"]);
        as("emp");
        body = await (await call(dashboard, get("/api/dashboard"))).json();
        expect(body.today.presentToday).toBe(1);
      } finally {
        await shared.db.leaveRequest.deleteMany({ where: { id: "lr-b1" } });
        await shared.db.leaveType.deleteMany({ where: { id: "lt" } });
        await shared.db.attendanceRecord.deleteMany({ where: { date: today } });
      }
    });

    it("limits report rows to the user's plants", async () => {
      const month = currentMonth(new Date(), "Asia/Kolkata");
      const rowCodes = async () => ((await (await call(reports, get(`/api/reports?month=${month}`))).json()).rows as { employeeCode: string }[]).map((r) => r.employeeCode).sort();
      as("hr");
      // X9 exited without a leaving date, so reports still list them (unchanged behaviour).
      expect(await rowCodes()).toEqual(["A1", "B1", "M", "N1", "X9"]);
      await limit("u-hr", ["L2"]);
      expect(await rowCodes()).toEqual(["B1"]);
      as("mgr");
      await limit("u-mgr", ["L1"]);
      expect(await rowCodes()).toEqual(["A1", "M"]);
    });
  });

  describe("plant master", () => {
    it("validates state, code, head and licence date", async () => {
      const create = (data: Record<string, unknown>) => call(createLocation, send("POST", "/api/locations", data));
      expect((await create({ name: "Bad State", state: "XX" })).status).toBe(400);
      expect((await create({ name: "Bad Date", factoryLicenceValidTo: "2027-02-30" })).status).toBe(400);
      expect((await create({ name: "Bad Reg", pfEstablishmentCode: "PF 12;" })).status).toBe(400);
      expect((await create({ name: "Dup Code", code: "pa" })).status).toBe(409);
      expect((await create({ name: "Exited Head", headEmployeeId: "gone" })).status).toBe(400);
      expect((await create({ name: "Foreign Head", headEmployeeId: "z1" })).status).toBe(400);

      // Older clients send only name/address/geo.
      const plain = await create({ name: "Legacy Office", address: "MG Road" });
      expect(plain.status).toBe(201);
      expect((await plain.json()).location).toMatchObject({ kind: "PLANT", code: null, state: null, isActive: true });

      const full = await create({
        name: "Chakan Plant", code: "chk1", kind: "PLANT", state: "mh", headEmployeeId: "mgr", pfEstablishmentCode: "mhban0012345000",
        esiEmployerCode: "31000123450001001", factoryLicenceNo: "FL/123", factoryLicenceValidTo: "2027-03-31", ptRegistrationNo: "PT-99", lwfRegistrationNo: "",
      });
      expect(full.status).toBe(201);
      const plant = (await full.json()).location;
      expect(plant).toMatchObject({ code: "CHK1", state: "MH", headEmployeeId: "mgr", pfEstablishmentCode: "MHBAN0012345000", lwfRegistrationNo: null });
      expect(new Date(plant.factoryLicenceValidTo).toISOString().slice(0, 10)).toBe("2027-03-31");

      const patch = (id: string, data: Record<string, unknown>) => call(updateLocation, send("PATCH", `/api/locations?id=${id}`, data));
      expect((await patch(plant.id, { code: "PB" })).status).toBe(409);
      expect((await patch(plant.id, { state: "or" })).status).toBe(200);
      expect((await shared.db.location.findUniqueOrThrow({ where: { id: plant.id } })).state).toBe("OD");
      expect((await patch(plant.id, { code: "CHK1", isActive: false })).status).toBe(200);
      // An existing head who later exits does not block other edits.
      await shared.db.employee.update({ where: { id: "mgr" }, data: { status: "EXITED" } });
      try {
        expect((await patch(plant.id, { headEmployeeId: "mgr", factoryLicenceNo: "FL/124" })).status).toBe(200);
        expect((await patch(plant.id, { headEmployeeId: "gone" })).status).toBe(400);
      } finally {
        await shared.db.employee.update({ where: { id: "mgr" }, data: { status: "ACTIVE" } });
      }
      const audits = await shared.db.auditLog.findMany({ where: { action: "LOCATION_UPDATED", entityId: plant.id }, orderBy: { createdAt: "asc" } });
      expect(audits[0]?.metaJson).toMatchObject({ before: { state: "MH" }, after: { state: "OD" } });
      expect(audits[1]?.metaJson).toMatchObject({ before: { isActive: true }, after: { isActive: false } });

      // Another company may reuse a code; its plants never show up here.
      as("admin2");
      expect((await create({ name: "Chakan Twin", code: "CHK1" })).status).toBe(201);
      const theirs = (await (await call(listLocations, get("/api/locations"))).json()).locations.map((l: { name: string }) => l.name);
      expect(theirs).not.toContain("Chakan Plant");
      as("admin2");
      expect((await patch(plant.id, { name: "Hijack" })).status).toBe(404);

      // Statutory registrations are for ADMIN/HR only.
      as("emp");
      const seen = (await (await call(listLocations, get("/api/locations"))).json()).locations.find((l: { id: string }) => l.id === plant.id);
      expect(seen.pfEstablishmentCode).toBeUndefined();
      expect(seen.headEmployee).toMatchObject({ id: "mgr" });
      expect((await create({ name: "Nope" })).status).toBe(403);
    });

    it("refuses to delete a plant users are limited to", async () => {
      const created = await (await call(createLocation, send("POST", "/api/locations", { name: "Temp Site", kind: "SITE" }))).json();
      await limit("u-hr", [created.location.id]);
      expect((await call(deleteLocation, send("DELETE", `/api/locations?id=${created.location.id}`))).status).toBe(409);
      await limit("u-hr", []);
      expect((await call(deleteLocation, send("DELETE", `/api/locations?id=${created.location.id}`))).status).toBe(200);
    });

    it("keeps department and shift-type plants inside the company", async () => {
      expect((await call(createOrg, send("POST", "/api/departments", { name: "Paint Shop", code: "PNT", locationId: "X1" }))).status).toBe(400);
      const dept = await call(createOrg, send("POST", "/api/departments", { name: "Paint Shop", code: "PNT", locationId: "L1" }));
      expect(dept.status).toBe(201);
      const department = (await dept.json()).department;
      expect(department.locationId).toBe("L1");
      expect((await call(updateOrg, send("PATCH", "/api/departments", { id: department.id, kind: "DEPARTMENT", name: "Paint Shop", locationId: "X1" }))).status).toBe(400);
      expect((await call(updateOrg, send("PATCH", "/api/departments", { id: department.id, kind: "DEPARTMENT", name: "Paint Shop", locationId: null }))).status).toBe(200);
      const listed = (await (await call(listOrg, get("/api/departments"))).json()).departments.find((d: { id: string }) => d.id === department.id);
      expect(listed.locationId).toBeNull();

      const shift = { action: "create", name: "Plant A General", code: "PAG", startTime: "09:00", endTime: "18:00" };
      expect((await call(shiftAction, send("POST", "/api/shifts", { ...shift, locationId: "X1" }))).status).toBe(400);
      const made = await call(shiftAction, send("POST", "/api/shifts", { ...shift, locationId: "L1" }));
      expect(made.status).toBe(201);
      const shiftType = (await made.json()).shiftType;
      expect(shiftType.locationId).toBe("L1");
      expect((await call(shiftAction, send("POST", "/api/shifts", { action: "update", id: shiftType.id, locationId: "X1" }))).status).toBe(400);
      expect((await call(shiftAction, send("POST", "/api/shifts", { action: "update", id: shiftType.id, locationId: "L2" }))).status).toBe(200);
      const types = (await (await call(getShifts, get("/api/shifts"))).json()).shiftTypes;
      expect(types.find((t: { id: string }) => t.id === shiftType.id).locationId).toBe("L2");
    });
  });

  describe("plant access API", () => {
    it("lets only administrators set same-company plants for limitable users", async () => {
      const put = (userId: string, locationIds: string[]) => call(putAccess, send("PUT", "/api/users/plants", { userId, locationIds }));
      as("hr");
      expect((await put("u-hr", [])).status).toBe(403);
      expect((await call(getAccess, get("/api/users/plants"))).status).toBe(403);

      as("admin");
      expect((await put("u-hr", ["L1", "L1"])).status).toBe(200);
      expect((await shared.db.userPlantAccess.findMany({ where: { userId: "u-hr" } })).map((r) => r.locationId)).toEqual(["L1"]);
      expect((await put("u-hr", ["L1", "X1"])).status).toBe(400);
      expect((await put("u-admin2", ["L1"])).status).toBe(404);
      expect((await put("u-admin", ["L1"])).status).toBe(400);
      expect((await put("u-con", ["L1"])).status).toBe(400);
      expect((await put("u-hr", ["L2"])).status).toBe(200);

      const listed = (await (await call(getAccess, get("/api/users/plants"))).json()).users;
      expect(listed.find((u: { id: string }) => u.id === "u-hr")).toMatchObject({ locationIds: ["L2"], limitable: true });
      expect(listed.find((u: { id: string }) => u.id === "u-admin")).toMatchObject({ limitable: false });
      expect(listed.map((u: { id: string }) => u.id)).not.toContain("u-admin2");
      const audit = await shared.db.auditLog.findFirst({ where: { action: "USER_PLANT_ACCESS_UPDATED", entityId: "u-hr" }, orderBy: { createdAt: "desc" } });
      expect(audit?.metaJson).toMatchObject({ before: ["L1"], after: ["L2"] });

      expect((await put("u-hr", [])).status).toBe(200);
      expect(await shared.db.userPlantAccess.count({ where: { userId: "u-hr" } })).toBe(0);
      expect((await call(getAccess, get("/api/users/plants?userId=u-admin2"))).status).toBe(404);
    });
  });

  describe("permission overrides", () => {
    const put = (changes: unknown[]) => call(putPermissions, send("PUT", "/api/permissions", { changes }));
    const cell = async (permission: string) => ((await (await call(getPermissions, get("/api/permissions"))).json()).permissions as { key: string; effective: Record<string, string>; overridden: Record<string, boolean> }[]).find((p) => p.key === permission)!;

    it("stores overrides with an audit trail and resets them to the default", async () => {
      expect((await cell("leave.approve")).effective.MANAGER).toBe("TEAM");
      const saved = await put([{ role: "MANAGER", permission: "leave.approve", scope: "PLANT" }]);
      expect(saved.status).toBe(200);
      expect((await saved.json()).changes).toEqual([{ role: "MANAGER", permission: "leave.approve", before: "TEAM", after: "PLANT" }]);
      const now = await cell("leave.approve");
      expect(now.effective.MANAGER).toBe("PLANT");
      expect(now.overridden.MANAGER).toBe(true);
      expect(await permissionScope({ companyId: "c", role: "MANAGER" }, "leave.approve")).toBe("PLANT");
      const audit = await shared.db.auditLog.findFirst({ where: { companyId: "c", action: "PERMISSIONS_UPDATED" }, orderBy: { createdAt: "desc" } });
      expect(audit?.metaJson).toMatchObject({ changes: [{ before: "TEAM", after: "PLANT" }] });

      // Saving the default value removes the row.
      expect((await put([{ role: "MANAGER", permission: "leave.approve", scope: "TEAM" }])).status).toBe(200);
      expect(await shared.db.rolePermission.count({ where: { companyId: "c" } })).toBe(0);
      expect((await put([{ role: "HR", permission: "payroll.approve", scope: "COMPANY" }])).status).toBe(200);
      expect((await put([{ role: "HR", permission: "payroll.approve", scope: null }])).status).toBe(200);
      expect(await shared.db.rolePermission.count({ where: { companyId: "c" } })).toBe(0);
    });

    it("refuses invalid changes and the administrator lock-out", async () => {
      expect((await put([{ role: "ADMIN", permission: "permissions.manage", scope: "NONE" }])).status).toBe(400);
      expect((await put([{ role: "HR", permission: "payroll.run", scope: "TEAM" }])).status).toBe(400);
      expect((await put([{ role: "CONTRACTOR", permission: "employees.view", scope: "COMPANY" }])).status).toBe(400);
      expect((await put([{ role: "HR", permission: "made.up", scope: "COMPANY" }])).status).toBe(400);
      expect((await put([{ role: "BOSS", permission: "leave.approve", scope: "COMPANY" }])).status).toBe(400);
      expect(await shared.db.rolePermission.count()).toBe(0);
      // A stray stored row cannot lock administrators out either.
      await shared.db.rolePermission.create({ data: { companyId: "c", role: "ADMIN", permission: "permissions.manage", scope: "NONE" } });
      try {
        expect((await call(getPermissions, get("/api/permissions"))).status).toBe(200);
        expect((await cell("permissions.manage")).effective.ADMIN).toBe("COMPANY");
      } finally {
        await shared.db.rolePermission.deleteMany({});
      }
    });

    it("needs permissions.manage to read and the ADMIN role to change", async () => {
      as("hr");
      expect((await call(getPermissions, get("/api/permissions"))).status).toBe(403);
      as("admin");
      expect((await put([{ role: "HR", permission: "permissions.manage", scope: "COMPANY" }])).status).toBe(200);
      try {
        as("hr");
        const body = await (await call(getPermissions, get("/api/permissions"))).json();
        expect(body.canEdit).toBe(false);
        expect((await put([{ role: "HR", permission: "payroll.approve", scope: "COMPANY" }])).status).toBe(403);
        as("mgr");
        expect((await call(getPermissions, get("/api/permissions"))).status).toBe(403);
      } finally {
        await shared.db.rolePermission.deleteMany({});
      }
    });

    it("keeps each company's overrides to itself", async () => {
      expect((await put([{ role: "MANAGER", permission: "reports.view", scope: "NONE" }])).status).toBe(200);
      try {
        as("admin2");
        expect((await cell("reports.view")).effective.MANAGER).toBe("TEAM");
        expect(await permissionScope({ companyId: "c2", role: "MANAGER" }, "reports.view")).toBe("TEAM");
        expect((await put([{ role: "MANAGER", permission: "reports.view", scope: "COMPANY" }])).status).toBe(200);
        as("admin");
        expect((await cell("reports.view")).effective.MANAGER).toBe("NONE");
        expect(await permissionScope({ companyId: "c", role: "MANAGER" }, "reports.view")).toBe("NONE");
      } finally {
        await shared.db.rolePermission.deleteMany({});
      }
    });
  });
});
