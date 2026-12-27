import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { startTestDb, type TestDb } from "./helpers/test-db";

/**
 * Audit "A: setup and people" fixes against a real MySQL database with every
 * migration applied: settings validation and viewer flags, employee bank and
 * date-of-birth checks, shift timing limits, document review remarks, HR
 * tasks, compliance retirement reasons, report sharing and the first-login
 * dashboard. Auth is mocked at the session boundary.
 */

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: shared.employeeId ? "Tester Person" : `${shared.sub}@example.test`, companyName: "Company", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as getSettings, PATCH as patchSettings } from "../src/app/api/settings/route";
import { POST as createEmployee } from "../src/app/api/employees/route";
import { PATCH as patchEmployee } from "../src/app/api/employees/[id]/route";
import { POST as shiftAction } from "../src/app/api/shifts/route";
import { GET as readDocuments, POST as uploadDocument, PATCH as verifyDocument } from "../src/app/api/documents/route";
import { GET as listTasks, POST as taskAction } from "../src/app/api/tasks/route";
import { PATCH as ruleAction } from "../src/app/api/compliance/rules/route";
import { GET as builderMeta } from "../src/app/api/reports/builder/route";
import { GET as dashboard } from "../src/app/api/dashboard/route";
import { clearModuleCache } from "../src/lib/modules";
import { todayISO } from "../src/lib/utils";

type Who = "admin" | "hr" | "mgr" | "emp" | "lonelyAdmin";
const USERS: Record<Who, { sub: string; role: string; employeeId?: string }> = {
  admin: { sub: "u-admin", role: "ADMIN", employeeId: "adm" },
  lonelyAdmin: { sub: "u-admin2", role: "ADMIN" },
  hr: { sub: "u-hr", role: "HR", employeeId: "hr" },
  mgr: { sub: "u-mgr", role: "MANAGER", employeeId: "mgr" },
  emp: { sub: "u-emp", role: "EMPLOYEE", employeeId: "a1" },
};
const as = (who: Who) => Object.assign(shared, { employeeId: undefined, companyId: "c" }, USERS[who]);

type Route = (req: Request, ctx: never) => Promise<Response>;
const json = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
async function call(route: Route, method: string, path: string, body?: unknown, id?: string) {
  const res = await route(json(method, path, body), (id ? { params: Promise.resolve({ id }) } : undefined) as never);
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
async function upload(fields: Record<string, string>) {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new Blob(["%PDF-1.4 test document"]), "file.pdf");
  const req = new Request("http://localhost/api/documents", { method: "POST", body: form });
  req.headers.set("content-length", String((await req.clone().arrayBuffer()).byteLength));
  const res = await uploadDocument(req, undefined);
  return { status: res.status, body: await res.json() as { id?: string; error?: string } };
}

describe("audit A: setup and people", () => {
  let t: TestDb;
  let db: PrismaClient;
  const today = () => todayISO(new Date(), "Asia/Kolkata");
  const daysFromToday = (n: number) => new Date(Date.parse(`${today()}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

  beforeAll(async () => {
    t = await startTestDb("audit-a-setup");
    db = t.db;
    shared.db = db;
    await db.company.create({ data: { id: "c", name: "Company", code: "C", trialEndsAt: new Date("2031-01-01"), paidUntil: new Date("2031-06-30") } });
    await db.location.create({ data: { id: "L1", companyId: "c", name: "Plant A", code: "PA" } });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE")] });
    const employee = (id: string, code: string, extra: Record<string, unknown> = {}) =>
      ({ id, companyId: "c", employeeCode: code, firstName: id === "hr" ? "Anjali" : id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), locationId: "L1", ...extra });
    await db.employee.create({ data: employee("mgr", "M", { userId: "u-mgr" }) });
    await db.employee.createMany({ data: [employee("adm", "ADM", { userId: "u-admin" }), employee("hr", "HR1", { userId: "u-hr" }), employee("a1", "A1", { managerId: "mgr", userId: "u-emp" })] });
  }, 180_000);

  beforeEach(async () => {
    vi.stubEnv("DOCUMENT_KEY_HEX", "ab".repeat(32));
    clearModuleCache();
    await db.rolePermission.deleteMany({});
    as("admin");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await t?.stop();
  }, 120_000);

  describe("settings (A2, A3, A7)", () => {
    it("names the field in validation errors and refuses a malformed GSTIN or a mismatched state code", async () => {
      const zone = await call(patchSettings as Route, "PATCH", "/api/settings", { timezone: "Mars/Base" });
      expect(zone.status).toBe(400);
      expect(zone.body.error).toMatch(/Company timezone: use an IANA name/);
      const short = await call(patchSettings as Route, "PATCH", "/api/settings", { billing: { companyGstin: "27AAPFU0939F1Z" } });
      expect(short.status).toBe(400);
      expect(short.body.error).toMatch(/Company GSTIN/);
      const state = await call(patchSettings as Route, "PATCH", "/api/settings", { billing: { companyStateCode: "Maharashtra" } });
      expect(state.body.error).toMatch(/2-digit GST state code/);
      const mismatch = await call(patchSettings as Route, "PATCH", "/api/settings", { billing: { companyGstin: "27AAPFU0939F1ZV", companyStateCode: "29" } });
      expect(mismatch.status).toBe(400);
      expect(mismatch.body.error).toMatch(/does not match the GSTIN.*27/);
      const ok = await call(patchSettings as Route, "PATCH", "/api/settings", { billing: { companyGstin: " 27aapfu0939f1zv ", companyStateCode: "27" } });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      const stored = (await db.companySettings.findUniqueOrThrow({ where: { companyId: "c" } })).billingJson as { companyGstin?: string };
      expect(stored.companyGstin).toBe("27AAPFU0939F1ZV");
    });

    it("tells the page which device and PIN sections the viewer may open", async () => {
      as("mgr");
      expect((await call(getSettings as Route, "GET", "/api/settings")).body.viewer).toMatchObject({ role: "MANAGER", canManageDevices: false, canManagePins: false });
      as("hr");
      expect((await call(getSettings as Route, "GET", "/api/settings")).body.viewer).toMatchObject({ canManageDevices: true, canManagePins: true });
      await db.rolePermission.create({ data: { companyId: "c", role: "HR", permission: "attendance.devices.manage", scope: "NONE" } });
      clearModuleCache();
      expect((await call(getSettings as Route, "GET", "/api/settings")).body.viewer).toMatchObject({ canManageDevices: false, canManagePins: true });
    });
  });

  describe("employees (A4, A5)", () => {
    const base = { firstName: "New", lastName: "Hire", dateOfJoining: "2026-01-05", createLogin: false, locationId: "L1" };

    it("refuses a bank account that is not 9 to 18 digits and stores it without separators", async () => {
      as("hr");
      const bad = await call(createEmployee as Route, "POST", "/api/employees", { ...base, employeeCode: "BK-1", email: "bk1@example.test", bankAccount: "12AB" });
      expect(bad.status).toBe(400);
      expect(bad.body.error).toMatch(/Bank account must be 9 to 18 digits/);
      const ok = await call(createEmployee as Route, "POST", "/api/employees", { ...base, employeeCode: "BK-2", email: "bk2@example.test", bankAccount: "1234 5678 9012" });
      expect(ok.status, JSON.stringify(ok.body)).toBe(201);
      expect((await db.employee.findUniqueOrThrow({ where: { id: ok.body.employee.id } })).bankAccount).toBe("123456789012");
    });

    it("refuses a future or post-joining date of birth and warns for a minor", async () => {
      as("hr");
      const future = await call(createEmployee as Route, "POST", "/api/employees", { ...base, employeeCode: "DB-1", email: "db1@example.test", dateOfBirth: daysFromToday(3) });
      expect(future.status).toBe(400);
      expect(future.body.error).toMatch(/cannot be in the future/);
      const minor = await call(createEmployee as Route, "POST", "/api/employees", { ...base, employeeCode: "DB-2", email: "db2@example.test", dateOfBirth: "2010-03-01" });
      expect(minor.status, JSON.stringify(minor.body)).toBe(201);
      expect(minor.body.warnings.join(" ")).toMatch(/under 18/);
      const adult = await call(createEmployee as Route, "POST", "/api/employees", { ...base, employeeCode: "DB-3", email: "db3@example.test", dateOfBirth: "1990-03-01" });
      expect(adult.body.warnings).toEqual([]);
      const edit = await call(patchEmployee as Route, "PATCH", `/api/employees/${adult.body.employee.id}`, { dateOfBirth: "2026-02-01" }, adult.body.employee.id);
      expect(edit.status).toBe(400);
      expect(edit.body.error).toMatch(/before the date of joining/);
    });
  });

  describe("shifts (A6)", () => {
    const shift = { action: "create", name: "Day", startTime: "09:00", endTime: "17:00" };

    it("refuses a grace period or break that does not fit the shift", async () => {
      const huge = await call(shiftAction as Route, "POST", "/api/shifts", { ...shift, code: "G1", graceMinutes: 600 });
      expect(huge.status).toBe(400);
      expect(huge.body.error).toMatch(/grace/i);
      const breakTooLong = await call(shiftAction as Route, "POST", "/api/shifts", { ...shift, code: "G2", breakMinutes: 480 });
      expect(breakTooLong.status).toBe(400);
      expect(breakTooLong.body.error).toMatch(/break/i);
      // 09:00-11:00 with a 30-minute break leaves 90 working minutes.
      const graceTooLong = await call(shiftAction as Route, "POST", "/api/shifts", { ...shift, code: "G3", endTime: "11:00", breakMinutes: 30, graceMinutes: 120 });
      expect(graceTooLong.status).toBe(400);
      expect(graceTooLong.body.error).toMatch(/grace/i);
      const ok = await call(shiftAction as Route, "POST", "/api/shifts", { ...shift, code: "G4", breakMinutes: 30, graceMinutes: 15 });
      expect(ok.status, JSON.stringify(ok.body)).toBeLessThan(300);
    });
  });

  describe("documents (A13)", () => {
    it("shows HR the reviewer's name and the owner only the rejection reason", async () => {
      as("hr");
      const doc = await upload({ code: "A1", category: "PAN" });
      expect(doc.status).toBe(201);
      expect((await call(verifyDocument as Route, "PATCH", "/api/documents", { id: doc.body.id, status: "REJECTED", remarks: "Photo is blurred" })).status).toBe(200);
      const hrRows = (await call(readDocuments as Route, "GET", "/api/documents?pageSize=200")).body.rows as { id: string; verifiedBy: string | null; remarks: string | null }[];
      expect(hrRows.find((r) => r.id === doc.body.id)).toMatchObject({ verifiedBy: "Anjali Person", remarks: "Photo is blurred" });
      as("emp");
      const own = (await call(readDocuments as Route, "GET", "/api/documents")).body.rows as Record<string, unknown>[];
      const mine = own.find((r) => r.id === doc.body.id);
      expect(mine).toMatchObject({ status: "REJECTED", remarks: "Photo is blurred" });
      expect(mine).not.toHaveProperty("verifiedBy");
    });
  });

  describe("HR tasks (A19)", () => {
    it("refuses a past due date and names people instead of showing emails", async () => {
      const past = await call(taskAction as Route, "POST", "/api/tasks", { action: "create", title: "Renew police verification", due: daysFromToday(-2), priority: "Normal", assignedTo: "u-hr" });
      expect(past.status).toBe(400);
      expect(past.body.error).toMatch(/past/);
      expect((await call(taskAction as Route, "POST", "/api/tasks", { action: "create", title: "Renew police verification", due: today(), priority: "Normal", assignedTo: "u-hr" })).status).toBe(200);
      const list = await call(listTasks as Route, "GET", "/api/tasks");
      expect(list.body.users).toEqual([{ id: "u-hr", email: "u-hr@example.test", name: "Anjali Person" }]);
      expect(list.body.people).toMatchObject({ "u-hr": "Anjali Person", "u-admin": "adm Person" });
      expect(list.body.today).toBe(today());
    });
  });

  describe("compliance rules (O3)", () => {
    it("refuses to retire a rule without a reason", async () => {
      const blank = await call(ruleAction as Route, "PATCH", "/api/compliance/rules", { action: "retire", id: "any", reason: "   " });
      expect(blank.status).toBe(400);
      expect(blank.body.error).toMatch(/reason/);
    });
  });

  describe("report sharing (C14)", () => {
    it("lists which roles may use a dataset's pay fields, following company overrides", async () => {
      as("hr");
      const before = (await call(builderMeta as Route, "GET", "/api/reports/builder")).body.datasets as { key: string; payRoles: string[] }[];
      const employees = before.find((d) => d.key === "employees")!;
      expect(employees.payRoles).toEqual(expect.arrayContaining(["ADMIN", "HR"]));
      expect(employees.payRoles).not.toContain("MANAGER");
      await db.rolePermission.create({ data: { companyId: "c", role: "MANAGER", permission: "employees.pay.view", scope: "COMPANY" } });
      clearModuleCache();
      const after = (await call(builderMeta as Route, "GET", "/api/reports/builder")).body.datasets as { key: string; payRoles: string[] }[];
      expect(after.find((d) => d.key === "employees")!.payRoles).toContain("MANAGER");
    });
  });

  describe("dashboard (A20)", () => {
    it("tells the page whether the viewer has an employee record", async () => {
      as("lonelyAdmin");
      const lonely = await call(dashboard as Route, "GET", "/api/dashboard");
      expect(lonely.status, JSON.stringify(lonely.body)).toBe(200);
      expect(lonely.body).toMatchObject({ hasEmployee: false, company: "Company", myToday: null });
      as("emp");
      expect((await call(dashboard as Route, "GET", "/api/dashboard")).body.hasEmployee).toBe(true);
    });
  });
});
