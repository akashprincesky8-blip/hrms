import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import bcrypt from "bcryptjs";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

/**
 * Labour-provider module.
 *
 * The product question: some organizations employ labour contractors and some
 * do not. The **platform administrator** decides per organization whether the
 * module is part of its product. This file pins the behaviour that matters:
 *
 *  - off by default: a new organization gets no Contractors menu and its APIs
 *    refuse, even for an administrator;
 *  - the platform admin's switch is the only way on, and switching off also
 *    removes the provider logins it granted;
 *  - a provider login sees only its own workers, with no employee pay, no other
 *    provider and no other module (payroll, employees, settings all refuse);
 *  - HR's one-time password is the only credential ever returned; resets and
 *    revocation kill an open portal session.
 */
const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  role: "ADMIN",
  sub: "hr-user",
  companyId: "c",
  contractorId: undefined as string | undefined,
  platform: false,
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({
    sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId,
    employeeId: undefined, name: "User", tokenVersion: 0, loginMethod: "password", contractorId: shared.contractorId,
  }),
  getPunchSession: async () => null,
  signSession: async () => "test-token",
  SESSION_COOKIE: "nupurhrms_session",
  TERMINAL_COOKIE: "nupurhrms_terminal",
}));
vi.mock("@/lib/platform-auth", () => ({
  requirePlatformAdmin: async () => {
    if (!shared.platform) throw new ApiError(401, "Platform sign-in required");
    return { id: "pa", email: "pa@example.test", name: "Platform" };
  },
  signPlatformSession: async () => "platform-token",
  PLATFORM_COOKIE: "nupurhrms_platform_session",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as listContractors, POST as mutateContractor } from "../src/app/api/contractors/route";
import { GET as listInvoices } from "../src/app/api/contractors/invoices/route";
import { GET as providerAccounts, POST as providerAccount, PATCH as providerAccountPatch, DELETE as providerAccountDelete } from "../src/app/api/contractors/account/route";
import { GET as supplierPortal } from "../src/app/api/supplier/route";
import { PATCH as platformOrg } from "../src/app/api/platform/organizations/[id]/route";
import { GET as payrollPayslips } from "../src/app/api/payroll/payslips/route";
import { GET as employeeList } from "../src/app/api/employees/route";
import { PATCH as settingsPatch } from "../src/app/api/settings/route";
import { clearModuleCache } from "../src/lib/modules";
import { ApiError } from "../src/lib/errors";

const req = (method: string, path: string, data?: unknown) =>
  new Request(`http://localhost${path}`, {
    method,
    headers: { "content-type": "application/json" },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
const call = (handler: (r: Request, c: unknown) => Promise<Response>, request: Request) => handler(request, undefined);

describe("labour-provider module", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    dir = await mkdtemp(join(tmpdir(), "hrms-labour-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) {
      await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    }
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (o: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    // Platform changes are audited; the actor must exist.
    await shared.db.platformAdmin.create({ data: { id: "pa", slot: 1, name: "Platform", email: "pa@example.test", passwordHash: "x" } });
  }, 180_000);

  beforeEach(async () => {
    shared.role = "ADMIN";
    shared.sub = "hr-user";
    shared.companyId = "c";
    shared.contractorId = undefined;
    shared.platform = true;
    clearModuleCache();
    await shared.db.rateLimitBucket.deleteMany({});
    await shared.db.supplierInvoice.deleteMany({});
    await shared.db.contractorWorker.deleteMany({});
    await shared.db.contractor.deleteMany({});
    await shared.db.attendanceRecord.deleteMany({});
    await shared.db.employee.deleteMany({});
    await shared.db.user.deleteMany({});
    await shared.db.companySettings.deleteMany({});
    await shared.db.company.deleteMany({});

    // A brand-new organization: the platform administrator has not granted the
    // labour module yet, so it is off.
    await shared.db.company.create({ data: { id: "c", name: "Plant Co", code: "PLANT" } });
    await shared.db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {}, weekOffDays: 0 } });
    await shared.db.user.create({ data: { id: "hr-user", companyId: "c", email: "hr@example.test", passwordHash: "x", role: "ADMIN" } });
    const employee = await shared.db.employee.create({
      data: { id: "w1", companyId: "c", employeeCode: "CW1", firstName: "Ramesh", lastName: "Pawar", email: "w1@example.test", dateOfJoining: new Date("2023-01-01"), employmentType: "CONTRACT" },
    });
    await shared.db.employee.create({
      data: { id: "w2", companyId: "c", employeeCode: "CW2", firstName: "Iqbal", lastName: "Sheikh", email: "w2@example.test", dateOfJoining: new Date("2023-01-01"), employmentType: "CONTRACT" },
    });
    await shared.db.contractor.create({ data: { id: "p1", companyId: "c", name: "Shakti Manpower" } });
    await shared.db.contractor.create({ data: { id: "p2", companyId: "c", name: "Other Manpower" } });
    await shared.db.contractorWorker.create({ data: { id: "cw1", contractorId: "p1", employeeId: employee.id, name: "Ramesh Pawar", trade: "Fitter", date: new Date("2025-06-01") } });
  }, 60_000);

  afterAll(async () => {
    await shared.db?.$disconnect();
    await client?.end();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 180_000);

  const setModules = (id: string, modules: Record<string, boolean>) =>
    platformOrg(req("PATCH", `/api/platform/organizations/${id}`, { action: "set-modules", modules }), { params: Promise.resolve({ id }) }) as Promise<Response>;

  it("is off for a new organization until the platform administrator grants it", async () => {
    // Tenant admin, not platform admin: cannot switch its own module on.
    shared.platform = false;
    expect((await setModules("c", { contractors: true })).status).toBe(401);

    // Off: no roster, no invoices — even for the tenant administrator.
    expect((await call(listContractors, req("GET", "/api/contractors?month=2025-06"))).status).toBe(403);
    expect((await call(listInvoices, req("GET", "/api/contractors/invoices?month=2025-06"))).status).toBe(403);
    expect((await call(mutateContractor, req("POST", "/api/contractors", { action: "create", name: "New", contactPerson: "", phone: "", licenseNo: "" }))).status).toBe(403);
    expect((await call(providerAccounts, req("GET", "/api/contractors/account"))).status).toBe(403);

    // The platform administrator grants it; the very next request works.
    shared.platform = true;
    expect((await setModules("c", { contractors: true })).status).toBe(200);
    const roster = await call(listContractors, req("GET", "/api/contractors?month=2025-06&id=p1"));
    expect(roster.status).toBe(200);
    expect((await roster.json()).contractors.map((c: { id: string }) => c.id)).toContain("p1");
  });

  it("rejects an unknown module key instead of storing junk", async () => {
    expect((await setModules("c", { payroll_v2: true })).status).toBe(400);
    const company = await shared.db.company.findUniqueOrThrow({ where: { id: "c" } });
    expect(company.modulesJson).toBeNull();
  });

  it("gives a provider a portal login and shows it only its own workers", async () => {
    await setModules("c", { contractors: true });
    const created = await call(providerAccount, req("POST", "/api/contractors/account", { action: "create", id: "p1", email: "owner@shakti.example" }));
    expect(created.status).toBe(200);
    const body = await created.json();
    expect(body.temporaryPassword).toMatch(/^Cl!/);
    const user = await shared.db.user.findFirstOrThrow({ where: { email: "owner@shakti.example" } });
    expect(user.role).toBe("CONTRACTOR");
    expect(user.mustChangePassword).toBe(true);
    expect(user.passwordHash).not.toBe(body.temporaryPassword);
    expect(await bcrypt.compare(body.temporaryPassword, user.passwordHash)).toBe(true);

    // One provider = one login.
    expect((await call(providerAccount, req("POST", "/api/contractors/account", { action: "create", id: "p1", email: "second@shakti.example" }))).status).toBe(409);
    expect((await call(providerAccount, req("POST", "/api/contractors/account", { action: "create", id: "p2", email: "owner@shakti.example" }))).status).toBe(409);

    // As the provider: only p1's roster, and no employee pay anywhere.
    shared.role = "CONTRACTOR";
    shared.sub = user.id;
    shared.contractorId = "p1";
    const portal = await call(supplierPortal, req("GET", "/api/supplier?month=2025-06"));
    expect(portal.status).toBe(200);
    const data = await portal.json();
    expect(data.contractor.id).toBe("p1");
    expect(data.workers.map((w: { id: string }) => w.id)).toEqual(["cw1"]);
    expect(data.workers[0]).toMatchObject({ name: "Ramesh Pawar", code: "CW1", trade: "Fitter" });
    expect(Object.keys(data.workers[0])).not.toContain("net");
    expect(JSON.stringify(data)).not.toMatch(/netPay|grossEarnings|totalDeductions/);

    // No other module opens for a provider.
    for (const response of [
      await call(listContractors, req("GET", "/api/contractors?month=2025-06")),
      await call(payrollPayslips, req("GET", "/api/payroll/payslips?month=2025-06")),
      await call(employeeList, req("GET", "/api/employees")),
      await call(settingsPatch, req("PATCH", "/api/settings", { name: "Hacked" })),
      await call(providerAccounts, req("GET", "/api/contractors/account")),
    ]) {
      expect(response.status).toBe(403);
    }

    // The provider cannot pick another provider by asking nicely.
    const other = await call(supplierPortal, req("GET", "/api/supplier?month=2025-06&contractorId=p2"));
    expect(other.status).toBe(200);
    expect((await other.json()).contractor.id).toBe("p1");
  });

  it("scopes a provider portal to its own company and month", async () => {
    await setModules("c", { contractors: true });
    const created = await call(providerAccount, req("POST", "/api/contractors/account", { action: "create", id: "p1", email: "owner@shakti.example" }));
    expect(created.status).toBe(200);
    const user = await shared.db.user.findFirstOrThrow({ where: { email: "owner@shakti.example" } });
    shared.role = "CONTRACTOR";
    shared.sub = user.id;
    shared.contractorId = "p1";

    // A month with no roster entry and no attendance shows nothing at all.
    const empty = await (await call(supplierPortal, req("GET", "/api/supplier?month=2024-01"))).json();
    expect(empty.workers).toHaveLength(0);
    expect(empty.invoices).toHaveLength(0);

    // A stored day appears, and a month without roster entries does not leak it.
    await shared.db.attendanceRecord.create({
      data: { id: "a1", companyId: "c", employeeId: "w1", date: new Date("2025-06-03"), status: "PRESENT", checkInAt: new Date("2025-06-03T03:30:00Z"), checkOutAt: new Date("2025-06-03T12:30:00Z"), workedMinutes: 540, otMinutes: 60 },
    });
    const june = await (await call(supplierPortal, req("GET", "/api/supplier?month=2025-06"))).json();
    expect(june.workers[0].workedDays).toBe(1);
    expect(june.workers[0].otMinutes).toBe(60);
    expect(june.workers[0].days[0]).toMatchObject({ date: "2025-06-03", status: "PRESENT", workedMinutes: 540 });
    const may = await (await call(supplierPortal, req("GET", "/api/supplier?month=2025-05"))).json();
    expect(may.workers).toHaveLength(0);

    // Their own invoice is visible, another provider's is not.
    await shared.db.supplierInvoice.create({
      data: { id: "inv1", companyId: "c", contractorId: "p1", month: new Date("2025-06-01"), number: "INV-9", date: new Date("2025-06-30"), taxable: 50000, gst: 0, other: 0, total: 50000, status: "PENDING", preparedBy: "hr-user" },
    });
    await shared.db.supplierInvoice.create({
      data: { id: "inv2", companyId: "c", contractorId: "p2", month: new Date("2025-06-01"), number: "INV-OTHER", date: new Date("2025-06-30"), taxable: 9000, gst: 0, other: 0, total: 9000, status: "PENDING", preparedBy: "hr-user" },
    });
    const withInvoices = await (await call(supplierPortal, req("GET", "/api/supplier?month=2025-06"))).json();
    expect(withInvoices.invoices.map((i: { number: string }) => i.number)).toEqual(["INV-9"]);
  });

  it("closes the portal when HR resets or removes the login", async () => {
    await setModules("c", { contractors: true });
    await call(providerAccount, req("POST", "/api/contractors/account", { action: "create", id: "p1", email: "owner@shakti.example" }));
    const before = await shared.db.user.findFirstOrThrow({ where: { email: "owner@shakti.example" } });

    // Reset: new one-time password, and the old session's token version is stale.
    const reset = await call(providerAccount, req("POST", "/api/contractors/account", { action: "reset", id: "p1" }));
    expect(reset.status).toBe(200);
    expect((await reset.json()).temporaryPassword).toMatch(/^Cl!/);
    const afterReset = await shared.db.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(afterReset.tokenVersion).toBe(before.tokenVersion + 1);

    // Disable, then remove.
    expect((await call(providerAccountPatch, req("PATCH", "/api/contractors/account", { id: "p1", active: false }))).status).toBe(200);
    expect((await shared.db.user.findUniqueOrThrow({ where: { id: before.id } })).isActive).toBe(false);
    expect((await call(providerAccountDelete, req("DELETE", "/api/contractors/account?id=p1"))).status).toBe(200);
    const contractor = await shared.db.contractor.findUniqueOrThrow({ where: { id: "p1" } });
    expect(contractor.userId).toBeNull();
    const removed = await shared.db.user.findUniqueOrThrow({ where: { id: before.id } });
    expect(removed.isActive).toBe(false);
  });

  it("turning the module off removes provider logins and refuses the portal", async () => {
    await setModules("c", { contractors: true });
    await call(providerAccount, req("POST", "/api/contractors/account", { action: "create", id: "p1", email: "owner@shakti.example" }));
    const user = await shared.db.user.findFirstOrThrow({ where: { email: "owner@shakti.example" } });

    expect((await setModules("c", { contractors: false })).status).toBe(200);
    clearModuleCache("c");
    const contractor = await shared.db.contractor.findUniqueOrThrow({ where: { id: "p1" } });
    expect(contractor.userId).toBeNull();
    const revoked = await shared.db.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(revoked.isActive).toBe(false);
    expect(revoked.tokenVersion).toBe(user.tokenVersion + 1);

    shared.role = "CONTRACTOR";
    shared.sub = user.id;
    shared.contractorId = "p1";
    expect((await call(supplierPortal, req("GET", "/api/supplier"))).status).toBe(403);
    expect((await call(listContractors, req("GET", "/api/contractors?month=2025-06"))).status).toBe(403);
  });

  it("does not give a login to an inactive provider", async () => {
    await setModules("c", { contractors: true });
    await shared.db.contractor.update({ where: { id: "p1" }, data: { isActive: false } });
    expect((await call(providerAccount, req("POST", "/api/contractors/account", { action: "create", id: "p1", email: "owner@shakti.example" }))).status).toBe(409);
  });
});
