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
 * Audit fixes for employees, recruitment conversion, documents, letters,
 * users, settings and plants, against a real (embedded) Postgres with every
 * migration applied. Auth is mocked at the session boundary.
 */

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: undefined as string | undefined, companyId: "c", contractorId: undefined as string | undefined }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, contractorId: shared.contractorId, name: "Tester", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listEmployees, POST as createEmployee } from "../src/app/api/employees/route";
import { GET as getEmployee, PATCH as patchEmployee, DELETE as exitEmployee } from "../src/app/api/employees/[id]/route";
import { POST as createLogin } from "../src/app/api/employees/[id]/login/route";
import { POST as convertRoute } from "../src/app/api/recruitment/offers/[id]/convert/route";
import { GET as readDocuments, POST as uploadDocument, PATCH as verifyDocument } from "../src/app/api/documents/route";
import { GET as listLetters } from "../src/app/api/letters/route";
import { GET as readLetter } from "../src/app/api/letters/[id]/route";
import { PATCH as patchUser } from "../src/app/api/users/route";
import { GET as plantAccess } from "../src/app/api/users/plants/route";
import { GET as getSettings, PATCH as patchSettings } from "../src/app/api/settings/route";
import { GET as listLocations, POST as createLocation, PATCH as patchLocation, DELETE as deleteLocation } from "../src/app/api/locations/route";
import { GET as listOrg, POST as createOrg } from "../src/app/api/departments/route";
import { GET as listAnnouncements } from "../src/app/api/announcements/route";
import { clearModuleCache } from "../src/lib/modules";

type Who = "admin" | "hr" | "hrL1" | "mgr" | "emp" | "con";
const USERS: Record<Who, { sub: string; role: string; employeeId?: string; contractorId?: string }> = {
  admin: { sub: "u-admin", role: "ADMIN" },
  hr: { sub: "u-hr", role: "HR", employeeId: "hr" },
  hrL1: { sub: "u-hr1", role: "HR" },
  mgr: { sub: "u-mgr", role: "MANAGER", employeeId: "mgr" },
  emp: { sub: "u-emp", role: "EMPLOYEE", employeeId: "a1" },
  con: { sub: "u-con", role: "CONTRACTOR", contractorId: "k1" },
};
const as = (who: Who) => Object.assign(shared, { employeeId: undefined, contractorId: undefined, companyId: "c" }, USERS[who]);

type Route = (req: Request, ctx: never) => Promise<Response>;
const json = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
async function call(route: Route, method: string, path: string, body?: unknown, id?: string) {
  const res = await route(json(method, path, body), (id ? { params: Promise.resolve({ id }) } : undefined) as never);
  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = text ? JSON.parse(text) : {}; } catch { parsed = { raw: text }; }
  return { status: res.status, body: parsed as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
async function upload(fields: Record<string, string>, content = "%PDF-1.4 test document") {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  form.set("file", new Blob([content]), "file.pdf");
  const req = new Request("http://localhost/api/documents", { method: "POST", body: form });
  req.headers.set("content-length", String((await req.clone().arrayBuffer()).byteLength));
  const res = await uploadDocument(req, undefined);
  return { status: res.status, body: await res.json() as { id?: string; error?: string } };
}
const download = (id: string) => readDocuments(new Request(`http://localhost/api/documents?id=${encodeURIComponent(id)}`), undefined);
const listDocs = async (query = "") => {
  const res = await readDocuments(new Request(`http://localhost/api/documents${query}`), undefined);
  return { status: res.status, body: await res.json() as { rows: { id: string; ownerKind: string }[]; pagination: { total: number; totalPages: number } } };
};

describe("audit fixes: employees, documents, letters, settings", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  const grant = (role: string, permission: string, scope: string) =>
    db.rolePermission.create({ data: { companyId: "c", role: role as never, permission, scope: scope as never } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-audit-emp-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.create({ data: { id: "c", name: "Company", code: "C", modulesJson: { contractors: true }, trialEndsAt: new Date("2031-01-01"), paidUntil: new Date("2031-06-30") } });
    await db.company.create({ data: { id: "c2", name: "Other Co", code: "C2" } });
    await db.location.createMany({ data: [
      { id: "L1", companyId: "c", name: "Plant A", code: "PA", pfEstablishmentCode: "MHBAN0012345" },
      { id: "L2", companyId: "c", name: "Plant B", code: "PB" },
      { id: "X1", companyId: "c2", name: "Other Plant", code: "PA" },
    ] });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [
      user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hr1", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE"),
      user("u-con", "CONTRACTOR"), { ...user("u-elsewhere", "ADMIN", "c2"), email: "taken@other.test" },
    ] });
    await db.userPlantAccess.create({ data: { userId: "u-hr1", locationId: "L1" } });
    await db.shiftType.create({ data: { id: "sh1", companyId: "c", name: "General", code: "GEN", startTime: "09:00", endTime: "18:00" } });
    const employee = (id: string, code: string, locationId: string | null, extra: Record<string, unknown> = {}) =>
      ({ id, companyId: "c", employeeCode: code, firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"), locationId, ...extra });
    await db.employee.create({ data: employee("mgr", "M", "L1", { userId: "u-mgr" }) });
    await db.employee.createMany({ data: [
      employee("hr", "HR1", "L1", { userId: "u-hr" }),
      employee("a1", "A1", "L1", { managerId: "mgr", userId: "u-emp" }),
      employee("b1", "B1", "L2", { managerId: "mgr", userId: "u-emp2" }),
      employee("nologin", "N1", "L2"),
      { ...employee("z1", "Z1", "X1"), companyId: "c2" },
    ] });
    await db.contractor.create({ data: { id: "k1", companyId: "c", name: "Labour Co", userId: "u-con" } });
    await db.contractorLicence.create({ data: { id: "lic1", companyId: "c", contractorId: "k1", kind: "CLRA_LICENCE", number: "CLRA/1" } });
  }, 180_000);

  beforeEach(async () => {
    vi.stubEnv("DOCUMENT_KEY_HEX", "ab".repeat(32));
    clearModuleCache();
    await db.rolePermission.deleteMany({});
    as("admin");
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  const base = { firstName: "New", lastName: "Hire", dateOfJoining: "2026-01-05", createLogin: false };

  describe("employee creation (createEmployeeTx)", () => {
    it("stores statutory flags, skill category, manager and shift, with history and audit", async () => {
      as("hr");
      const res = await call(createEmployee as Route, "POST", "/api/employees", {
        ...base, email: "Statutory@Example.test", employeeCode: "st-1", locationId: "L1", managerId: "mgr", defaultShiftId: "sh1",
        skillCategory: "SKILLED", pfApplicable: false, epsEligible: false, higherPensionOpted: true, ptExempt: true, baseSalary: 21000,
      });
      expect(res.status).toBe(201);
      const row = await db.employee.findUniqueOrThrow({ where: { id: res.body.employee.id } });
      expect(row).toMatchObject({ employeeCode: "ST-1", email: "statutory@example.test", managerId: "mgr", defaultShiftId: "sh1", skillCategory: "SKILLED", pfApplicable: false, epsEligible: false, higherPensionOpted: true, ptExempt: true });
      expect(await db.employeeStatusHistory.count({ where: { employeeId: row.id, reason: "Joined" } })).toBe(1);
      const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: row.id, action: "EMPLOYEE_CREATED" } });
      expect(audit.metaJson).toMatchObject({ statutory: { pfApplicable: false, ptExempt: true }, sensitiveFieldsSet: ["baseSalary"] });
      expect(JSON.stringify(audit.metaJson)).not.toContain("21000");
    });

    it("defaults the statutory flags to today's behaviour", async () => {
      as("hr");
      const res = await call(createEmployee as Route, "POST", "/api/employees", { ...base, email: "plain@example.test", employeeCode: "PL-1", locationId: "L1" });
      expect(res.status).toBe(201);
      expect(res.body.employee).toMatchObject({ pfApplicable: true, epsEligible: true, higherPensionOpted: false, ptExempt: false });
    });

    it("refuses an email that differs only in case", async () => {
      as("hr");
      const res = await call(createEmployee as Route, "POST", "/api/employees", { ...base, email: "A1@EXAMPLE.TEST", employeeCode: "XX-1" });
      expect(res.status).toBe(409);
    });

    it("does not reveal that another company uses a login email (L8)", async () => {
      as("hr");
      const res = await call(createEmployee as Route, "POST", "/api/employees", { ...base, email: "taken@other.test", employeeCode: "TK-1", createLogin: true });
      expect(res.status).toBe(409);
      expect(res.body.error).toMatch(/cannot be used for a login/);
      expect(res.body.error).not.toMatch(/exist|already/i);
      expect(await db.employee.count({ where: { employeeCode: "TK-1" } })).toBe(0);

      as("hr");
      await db.employee.update({ where: { id: "nologin" }, data: { email: "taken@other.test" } });
      const login = await call(createLogin as Route, "POST", "/api/employees/nologin/login", {}, "nologin");
      expect(login.status).toBe(409);
      expect(login.body.error).not.toMatch(/exist|already|another/i);
      await db.employee.update({ where: { id: "nologin" }, data: { email: "nologin@example.test" } });
    });

    it("keeps plant-limited HR to their plants on create, edit and login (M1)", async () => {
      as("hrL1");
      expect((await call(createEmployee as Route, "POST", "/api/employees", { ...base, email: "p2@example.test", employeeCode: "P2", locationId: "L2" })).status).toBe(403);
      expect((await call(createEmployee as Route, "POST", "/api/employees", { ...base, email: "p0@example.test", employeeCode: "P0" })).status).toBe(400);
      expect((await call(createEmployee as Route, "POST", "/api/employees", { ...base, email: "p1@example.test", employeeCode: "P1", locationId: "L1" })).status).toBe(201);
      expect((await call(patchEmployee as Route, "PATCH", "/api/employees/a1", { locationId: "L2" }, "a1")).status).toBe(403);
      expect((await call(patchEmployee as Route, "PATCH", "/api/employees/a1", { locationId: null }, "a1")).status).toBe(400);
      expect((await call(createLogin as Route, "POST", "/api/employees/nologin/login", {}, "nologin")).status).toBe(404);
    });

    it("audits statutory flag changes and hides them from managers", async () => {
      as("hr");
      expect((await call(patchEmployee as Route, "PATCH", "/api/employees/a1", { ptExempt: true }, "a1")).status).toBe(200);
      const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: "a1", action: "EMPLOYEE_UPDATED" }, orderBy: { createdAt: "desc" } });
      expect(audit.metaJson).toMatchObject({ fields: ["ptExempt"], changes: { ptExempt: { before: "false", after: "true" } } });
      // HR cannot change their own statutory flags.
      expect((await call(patchEmployee as Route, "PATCH", "/api/employees/hr", { pfApplicable: false }, "hr")).status).toBe(403);
      as("mgr");
      const detail = await call(getEmployee as Route, "GET", "/api/employees/a1", undefined, "a1");
      expect(detail.status).toBe(200);
      expect(detail.body.employee).not.toHaveProperty("ptExempt");
      expect(detail.body.employee).not.toHaveProperty("baseSalary");
      const list = await call(listEmployees as Route, "GET", "/api/employees");
      expect(list.body.employees.every((e: Record<string, unknown>) => !("pfApplicable" in e))).toBe(true);
    });
  });

  describe("pick-list scoped by permission (UI-3)", () => {
    const codes = (res: { body: Record<string, any> }) => (res.body.employees as { employeeCode: string }[]).map((e) => e.employeeCode).sort(); // eslint-disable-line @typescript-eslint/no-explicit-any
    it("keeps ADMIN/HR behaviour without ?for= and scopes with it", async () => {
      as("mgr");
      expect((await call(listEmployees as Route, "GET", "/api/employees?view=options")).status).toBe(403);
      const team = await call(listEmployees as Route, "GET", "/api/employees?view=options&for=employees.view");
      expect(team.status).toBe(200);
      // The manager and direct reports (ST-1 reports to M too), nobody else.
      expect(codes(team)).toEqual(expect.arrayContaining(["A1", "B1", "M"]));
      expect(codes(team)).not.toContain("HR1");
      expect(codes(team)).not.toContain("N1");
      expect((await call(listEmployees as Route, "GET", "/api/employees?view=options&for=employees.edit")).status).toBe(403);
      expect((await call(listEmployees as Route, "GET", "/api/employees?view=options&for=nope.nothing")).status).toBe(400);
      as("emp");
      expect(codes(await call(listEmployees as Route, "GET", "/api/employees?view=options&for=leave.apply"))).toEqual(["A1"]);
      as("con");
      expect((await call(listEmployees as Route, "GET", "/api/employees?view=options&for=employees.view")).status).toBe(403);
      as("hrL1");
      const plant = codes(await call(listEmployees as Route, "GET", "/api/employees?view=options&for=employees.edit"));
      expect(plant).toContain("A1");
      expect(plant).not.toContain("B1");
    });
  });

  describe("employee exit permission (M2 employees.delete)", () => {
    it("is administrators only by default and follows the override within plants", async () => {
      as("hr");
      expect((await call(exitEmployee as Route, "DELETE", "/api/employees/b1", {}, "b1")).status).toBe(403);
      await grant("HR", "employees.delete", "COMPANY");
      as("hrL1");
      expect((await call(exitEmployee as Route, "DELETE", "/api/employees/b1", {}, "b1")).status).toBe(404);
    });
  });

  describe("offer conversion through createEmployeeTx (UI-1)", () => {
    it("creates the employee with skill category, manager and shift, keeping the response shape", async () => {
      await db.jobRequisition.create({ data: { id: "rq1", companyId: "c", title: "Fitter", reason: "NEW_POSITION", reasonNote: "Second shift needs a fitter", requestedById: "u-mgr", status: "APPROVED", locationId: "L1", headcount: 1 } });
      await db.jobOpening.create({ data: { id: "op1", companyId: "c", title: "Fitter", requisitionId: "rq1", locationId: "L1" } });
      await db.jobApplication.create({ data: { id: "app1", companyId: "c", openingId: "op1", candidateName: "Ravi Kumar", email: "ravi@example.test", stage: "OFFER" } });
      await db.offer.create({ data: { id: "of1", companyId: "c", applicationId: "app1", locationId: "L1", basicMonthly: 18000, ctcAnnual: 300000, joiningDate: new Date("2031-02-01"), expiresOn: new Date("2031-01-15"), createdById: "u-hr", status: "ACCEPTED" } });
      as("hr");
      const body = { employeeCode: "fit-1", firstName: "Ravi", lastName: "Kumar", email: "ravi@example.test", managerId: "mgr", defaultShiftId: "sh1", skillCategory: "SEMI_SKILLED", createLogin: true };
      const taken = await call(convertRoute as Route, "POST", "/api/recruitment/offers/of1/convert", { ...body, email: "taken@other.test" }, "of1");
      expect(taken.status).toBe(409);
      expect(taken.body.error).not.toMatch(/exist|already/i);
      const done = await call(convertRoute as Route, "POST", "/api/recruitment/offers/of1/convert", body, "of1");
      expect(done.status).toBe(201);
      expect(Object.keys(done.body).sort()).toEqual(["employee", "offer", "temporaryPassword"]);
      expect(done.body.offer).toEqual({ id: "of1", status: "CONVERTED" });
      const row = await db.employee.findUniqueOrThrow({ where: { id: done.body.employee.id } });
      expect(row).toMatchObject({ employeeCode: "FIT-1", managerId: "mgr", defaultShiftId: "sh1", skillCategory: "SEMI_SKILLED", locationId: "L1", pfApplicable: true });
      expect(Number(row.baseSalary)).toBe(18000);
      const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: row.id, action: "EMPLOYEE_CREATED" } });
      expect(audit.metaJson).toMatchObject({ fromOfferId: "of1", skillCategory: "SEMI_SKILLED" });
    });
  });

  describe("documents (UI-4, M1, D7, M2 documents.verify)", () => {
    it("stores candidate resumes for recruitment managers only", async () => {
      await db.jobRequisition.create({ data: { id: "rq2", companyId: "c", title: "Welder", reason: "NEW_POSITION", reasonNote: "More welding work this year", requestedById: "u-admin", status: "APPROVED", locationId: "L1" } });
      await db.jobOpening.create({ data: { id: "op2", companyId: "c", title: "Welder", requisitionId: "rq2", locationId: "L1" } });
      await db.jobApplication.create({ data: { id: "app2", companyId: "c", openingId: "op2", candidateName: "Asha Rao", email: "asha@example.test" } });
      as("emp");
      expect((await upload({ ownerKind: "CANDIDATE", jobApplicationId: "app2", category: "Resume" })).status).toBe(403);
      as("hr");
      const first = await upload({ ownerKind: "CANDIDATE", jobApplicationId: "app2", category: "Resume" });
      expect(first.status).toBe(201);
      const doc = await db.document.findUniqueOrThrow({ where: { id: first.body.id! } });
      expect(doc).toMatchObject({ companyId: "c", ownerKind: "CANDIDATE", employeeId: null });
      expect((await db.jobApplication.findUniqueOrThrow({ where: { id: "app2" } })).resumeDocumentId).toBe(doc.id);
      expect((await download(doc.id)).status).toBe(200);
      const candidates = await listDocs("?ownerKind=CANDIDATE");
      expect(candidates.body.rows.map((r) => r.id)).toEqual([doc.id]);
      expect((await listDocs()).body.rows.map((r) => r.id)).not.toContain(doc.id);
      // Replacing the resume removes the unlinked file.
      const second = await upload({ ownerKind: "CANDIDATE", jobApplicationId: "app2", category: "Resume" }, "%PDF-1.4 newer resume");
      expect(second.status).toBe(201);
      expect(await db.document.count({ where: { id: doc.id } })).toBe(0);
      as("emp");
      expect((await download(second.body.id!)).status).toBe(404);
      expect((await listDocs("?ownerKind=CANDIDATE")).status).toBe(403);
      as("mgr");
      expect((await download(second.body.id!)).status).toBe(404);
    });

    it("stores contractor proofs linked to a licence; the provider reads its own", async () => {
      as("emp");
      expect((await upload({ ownerKind: "CONTRACTOR", contractorId: "k1", category: "Licence copy" })).status).toBe(403);
      as("hr");
      const res = await upload({ ownerKind: "CONTRACTOR", contractorId: "k1", licenceId: "lic1", category: "Licence copy" });
      expect(res.status).toBe(201);
      expect((await db.contractorLicence.findUniqueOrThrow({ where: { id: "lic1" } })).documentId).toBe(res.body.id);
      expect((await db.document.findUniqueOrThrow({ where: { id: res.body.id! } })).ownerKind).toBe("CONTRACTOR");
      expect((await listDocs("?ownerKind=CONTRACTOR&contractorId=k1")).body.rows.map((r) => r.id)).toEqual([res.body.id]);
      as("con");
      expect((await download(res.body.id!)).status).toBe(200);
      expect((await listDocs("?ownerKind=CONTRACTOR")).body.rows.map((r) => r.id)).toEqual([res.body.id]);
      // The portal uploads for its own provider whatever contractorId it sends.
      const own = await upload({ ownerKind: "CONTRACTOR", contractorId: "someone-else", category: "Challan copy" });
      expect(own.status).toBe(201);
      as("emp");
      expect((await download(res.body.id!)).status).toBe(404);
    });

    it("limits HR to their plants, filters by company and paginates", async () => {
      as("hr");
      const b1Doc = await upload({ code: "B1", category: "PAN" });
      const a1Doc = await upload({ code: "A1", category: "PAN" });
      expect(b1Doc.status).toBe(201);
      expect((await db.document.findUniqueOrThrow({ where: { id: b1Doc.body.id! } })).companyId).toBe("c");
      const page = await listDocs("?pageSize=1");
      expect(page.body.rows).toHaveLength(1);
      expect(page.body.pagination.total).toBeGreaterThanOrEqual(2);
      as("hrL1");
      const visible = (await listDocs("?pageSize=200")).body.rows.map((r) => r.id);
      expect(visible).toContain(a1Doc.body.id);
      expect(visible).not.toContain(b1Doc.body.id);
      expect((await download(b1Doc.body.id!)).status).toBe(404);
      expect((await upload({ code: "B1", category: "PAN" })).status).toBe(404);
      const verify = await call(verifyDocument as Route, "PATCH", "/api/documents", { id: b1Doc.body.id, status: "APPROVED", remarks: "checked" });
      expect(verify.status).toBe(409);
      as("emp");
      expect((await call(verifyDocument as Route, "PATCH", "/api/documents", { id: a1Doc.body.id, status: "APPROVED", remarks: "checked" })).status).toBe(403);
      as("hrL1");
      expect((await call(verifyDocument as Route, "PATCH", "/api/documents", { id: a1Doc.body.id, status: "APPROVED", remarks: "checked" })).status).toBe(200);
      // Another company never sees the rows.
      Object.assign(shared, { sub: "u-elsewhere", role: "ADMIN", companyId: "c2", employeeId: undefined });
      expect((await download(a1Doc.body.id!)).status).toBe(404);
      expect((await listDocs()).body.rows).toEqual([]);
    });
  });

  describe("letters (M4)", () => {
    it("shows offer letters only to offer viewers at the offer's plant and withholds pay letter bodies", async () => {
      await db.jobApplication.create({ data: { id: "app3", companyId: "c", openingId: "op2", candidateName: "Bina Shah", email: "bina@example.test", stage: "OFFER" } });
      await db.offer.create({ data: { id: "of2", companyId: "c", applicationId: "app3", locationId: "L2", basicMonthly: 20000, ctcAnnual: 400000, joiningDate: new Date("2031-03-01"), expiresOn: new Date("2031-02-01"), createdById: "u-hr", status: "APPROVED" } });
      await db.issuedLetter.createMany({ data: [
        { id: "let-offer", companyId: "c", kind: "OFFER", refNo: "OFF/1", subject: "Offer", body: "Your annual CTC is INR 400000", issuedOn: new Date("2026-01-01"), issuedById: "u-hr", entityType: "Offer", entityId: "of2" },
        { id: "let-inc", companyId: "c", kind: "INCREMENT", refNo: "INC/1", subject: "Increment", body: "Your basic is now INR 30000", issuedOn: new Date("2026-01-01"), issuedById: "u-hr", employeeId: "a1" },
      ] });
      const ids = async () => ((await call(listLetters as Route, "GET", "/api/letters")).body.letters as { id: string }[]).map((l) => l.id);
      as("hr");
      expect(await ids()).toEqual(expect.arrayContaining(["let-offer", "let-inc"]));
      expect((await call(readLetter as Route, "GET", "/api/letters/let-offer", undefined, "let-offer")).body.letter.body).toContain("400000");
      as("hrL1");
      expect(await ids()).not.toContain("let-offer");
      expect((await call(readLetter as Route, "GET", "/api/letters/let-offer", undefined, "let-offer")).status).toBe(404);
      // An offer viewer without recruitment.manage / pay viewers without employees.pay.view: no text.
      await grant("HR", "recruitment.manage", "NONE");
      await grant("HR", "recruitment.offer.approve", "COMPANY");
      await grant("HR", "employees.pay.view", "NONE");
      as("hr");
      const offer = await call(readLetter as Route, "GET", "/api/letters/let-offer", undefined, "let-offer");
      expect(offer.status).toBe(200);
      expect(offer.body.letter.body).toBeNull();
      expect(offer.body.letter.bodyHidden).toBe(true);
      const increment = await call(readLetter as Route, "GET", "/api/letters/let-inc", undefined, "let-inc");
      expect(increment.body.letter.body).toBeNull();
      as("emp");
      expect((await call(readLetter as Route, "GET", "/api/letters/let-inc", undefined, "let-inc")).body.letter.body).toContain("30000");
    });
  });

  describe("staff directory and settings exposure (M6, L7)", () => {
    it("refuses labour-provider logins on locations, departments and announcements", async () => {
      as("con");
      expect((await call(listLocations as Route, "GET", "/api/locations")).status).toBe(403);
      expect((await call(listOrg as Route, "GET", "/api/departments")).status).toBe(403);
      expect((await call(listAnnouncements as Route, "GET", "/api/announcements")).status).toBe(403);
      as("emp");
      expect((await call(listLocations as Route, "GET", "/api/locations")).status).toBe(200);
      expect((await call(listOrg as Route, "GET", "/api/departments")).status).toBe(200);
      expect((await call(listAnnouncements as Route, "GET", "/api/announcements")).status).toBe(200);
    });

    it("gives managers plants without registrations and no plan dates", async () => {
      as("mgr");
      const res = await call(getSettings as Route, "GET", "/api/settings");
      expect(res.status).toBe(200);
      const plant = (res.body.company.locations as Record<string, unknown>[]).find((l) => l.id === "L1")!;
      expect(plant).not.toHaveProperty("pfEstablishmentCode");
      expect(plant).not.toHaveProperty("geoLat");
      expect(res.body.company).not.toHaveProperty("trialEndsAt");
      expect(res.body.company).not.toHaveProperty("paidUntil");
      expect(res.body.company).not.toHaveProperty("platformPlanId");
      as("admin");
      const full = await call(getSettings as Route, "GET", "/api/settings");
      expect((full.body.company.locations as Record<string, unknown>[]).find((l) => l.id === "L1")).toHaveProperty("pfEstablishmentCode", "MHBAN0012345");
    });
  });

  describe("permission keys enforced (M2)", () => {
    it("settings.manage: administrators by default, overrides honoured", async () => {
      as("hr");
      expect((await call(patchSettings as Route, "PATCH", "/api/settings", { weekOffDay: 0 })).status).toBe(403);
      await grant("HR", "settings.manage", "COMPANY");
      expect((await call(patchSettings as Route, "PATCH", "/api/settings", { weekOffDay: 0 })).status).toBe(200);
      expect((await call(patchSettings as Route, "PATCH", "/api/settings", { billing: { tallyEndpoint: "http://10.0.0.1:9000" } })).status).toBe(403);
      as("admin");
      expect((await call(patchSettings as Route, "PATCH", "/api/settings", { weekOffDay: 0 })).status).toBe(200);
    });

    it("users.manage and plants.access.manage: a granted non-admin cannot reach administrator access", async () => {
      as("hr");
      expect((await call(patchUser as Route, "PATCH", "/api/users", { userId: "u-emp2", role: "MANAGER" })).status).toBe(403);
      expect((await call(plantAccess as Route, "GET", "/api/users/plants")).status).toBe(403);
      await grant("HR", "users.manage", "COMPANY");
      await grant("HR", "plants.access.manage", "COMPANY");
      expect((await call(patchUser as Route, "PATCH", "/api/users", { userId: "u-emp2", role: "ADMIN" })).status).toBe(403);
      expect((await call(patchUser as Route, "PATCH", "/api/users", { userId: "u-admin", isActive: false })).status).toBe(403);
      expect((await call(patchUser as Route, "PATCH", "/api/users", { userId: "u-hr", role: "MANAGER" })).status).toBe(403);
      expect((await call(patchUser as Route, "PATCH", "/api/users", { userId: "u-emp2", role: "MANAGER" })).status).toBe(200);
      expect((await call(plantAccess as Route, "GET", "/api/users/plants")).status).toBe(200);
      as("hrL1");
      await grant("HR", "users.manage", "COMPANY").catch(() => undefined);
      expect((await call(patchUser as Route, "PATCH", "/api/users", { userId: "u-emp2", role: "EMPLOYEE" })).status).toBe(403);
      as("admin");
      expect((await call(patchUser as Route, "PATCH", "/api/users", { userId: "u-emp2", role: "EMPLOYEE" })).status).toBe(200);
    });

    it("org.manage and plants.manage follow the catalogue", async () => {
      as("mgr");
      expect((await call(createOrg as Route, "POST", "/api/departments", { name: "Quality", code: "QA" })).status).toBe(403);
      expect((await call(createLocation as Route, "POST", "/api/locations", { name: "Plant M" })).status).toBe(403);
      await grant("MANAGER", "org.manage", "COMPANY");
      expect((await call(createOrg as Route, "POST", "/api/departments", { name: "Quality", code: "QA" })).status).toBe(201);
      as("hr");
      expect((await call(createLocation as Route, "POST", "/api/locations", { name: "Plant H" })).status).toBe(201);
    });
  });

  describe("plant delete (D2)", () => {
    it("refuses a plant still used by records and offers deactivation", async () => {
      as("hr");
      const used = await call(createLocation as Route, "POST", "/api/locations", { name: "Plant Used", code: "PU" });
      const unused = await call(createLocation as Route, "POST", "/api/locations", { name: "Plant Empty", code: "PE" });
      const usedId = used.body.location.id as string;
      await db.department.create({ data: { companyId: "c", name: "Used dept", code: "UD", locationId: usedId } });
      await db.shiftType.create({ data: { companyId: "c", name: "Used shift", code: "US", startTime: "06:00", endTime: "14:00", locationId: usedId } });
      const refused = await call(deleteLocation as Route, "DELETE", `/api/locations?id=${usedId}`);
      expect(refused.status).toBe(409);
      expect(refused.body.error).toMatch(/department/);
      expect(refused.body.error).toMatch(/shift type/);
      expect(refused.body.error).toMatch(/deactivate/);
      expect((await call(patchLocation as Route, "PATCH", `/api/locations?id=${usedId}`, { isActive: false })).status).toBe(200);
      expect((await db.location.findUniqueOrThrow({ where: { id: usedId } })).isActive).toBe(false);
      expect((await call(deleteLocation as Route, "DELETE", `/api/locations?id=${unused.body.location.id}`)).status).toBe(200);
    });
  });
});
