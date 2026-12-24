import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Audit fixes for contractors, supplier invoices, client invoices, finance,
// Tally sync and the AI assistant, against the real migrations.
const shared = vi.hoisted(() => ({
  db: null as unknown as PrismaClient,
  role: "HR", sub: "u-hr", employeeId: undefined as string | undefined, contractorId: undefined as string | undefined,
  ai: { bodies: [] as { messages: { role: string; content: string }[] }[], reply: "ok" },
}));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0, loginMethod: "password", contractorId: shared.contractorId });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));
vi.mock("z-ai-web-dev-sdk", () => ({
  default: {
    create: async () => ({
      chat: { completions: { create: async (body: { messages: { role: string; content: string }[] }) => { shared.ai.bodies.push(body); return { choices: [{ message: { content: shared.ai.reply } }] }; } } },
    }),
  },
}));

import { GET as listInvoices } from "../src/app/api/invoices/route";
import { GET as listClients } from "../src/app/api/clients/route";
import { GET as roster, POST as rosterAction } from "../src/app/api/contractors/route";
import { DELETE as dropLogin, PATCH as toggleLogin, POST as loginAction } from "../src/app/api/contractors/account/route";
import { GET as supplierInvoices, POST as supplierInvoice } from "../src/app/api/contractors/invoices/route";
import { GET as financeList, POST as finance } from "../src/app/api/finance/route";
import { POST as tallySync } from "../src/app/api/tally/sync/route";
import { GET as chips, POST as assistant } from "../src/app/api/ai/assistant/route";
import { GET as listLicences, POST as addLicence } from "../src/app/api/contractors/compliance/licences/route";
import { PATCH as editLicence } from "../src/app/api/contractors/compliance/licences/[id]/route";
import { GET as dashboard } from "../src/app/api/contractors/compliance/route";
import { POST as submitChallan } from "../src/app/api/contractors/compliance/challans/route";
import { GET as mine } from "../src/app/api/contractors/compliance/mine/route";
import { GET as getDocument, POST as uploadDocument } from "../src/app/api/documents/route";
import { clearModuleCache } from "../src/lib/modules";
import { companyDay } from "../src/lib/lifecycle";

type Who = { sub: string; role: string; employeeId?: string; contractorId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HRA: Who = { sub: "u-hra", role: "HR", employeeId: "e-hra" }; // limited to plant A
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP_A: Who = { sub: "u-ea", role: "EMPLOYEE", employeeId: "e-ea" };
const EMP_B: Who = { sub: "u-eb", role: "EMPLOYEE", employeeId: "e-eb" };
const P1: Who = { sub: "u-p1", role: "CONTRACTOR", contractorId: "p1" };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.contractorId = who.contractorId; };

const GJ = "24BBBBB1111B1Z5";
const MH = "27AAAAA0000A1Z5";
const request = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
type Handler = (r: Request, c: never) => Promise<Response>;
async function call(who: Who, handler: Handler, method: string, path: string, body?: unknown, c?: unknown) {
  actAs(who);
  const response = await handler(request(method, path, body), c as never);
  const text = await response.text();
  let json: unknown = null;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, body: json as Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
}
async function upload(who: Who, fields: Record<string, string>) {
  actAs(who);
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set("file", new File([Buffer.from("%PDF-1.4 proof")], "proof.pdf", { type: "application/pdf" }));
  const response = await uploadDocument(new Request("http://localhost/api/documents", { method: "POST", body: form }), undefined as never);
  return { status: response.status, body: await response.json() };
}

describe("contractors, invoices, finance and AI audit fixes (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  const env = { gstin: process.env.COMPANY_GSTIN, state: process.env.COMPANY_STATE_CODE, key: process.env.DOCUMENT_KEY_HEX };

  beforeAll(async () => {
    process.env.COMPANY_GSTIN = GJ; // a Gujarat company: the old code only allowed GST for state 27
    process.env.COMPANY_STATE_CODE = "24";
    process.env.DOCUMENT_KEY_HEX = "ab".repeat(32);
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-contractors-finance-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;
    clearModuleCache();

    await db.company.create({ data: { id: "c", name: "Company", code: "C", modulesJson: { contractors: true } } });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A", state: "GJ" }, { id: "plant-b", companyId: "c", name: "Plant B", state: "GJ" }] });
    const person = (id: string, first: string, locationId: string | null, extra: object = {}) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: first, lastName: "Kumar", email: `${id}@example.test`, phone: null, dateOfJoining: new Date("2020-01-01"), locationId, ...extra });
    await db.employee.createMany({
      data: [
        person("e-admin", "Admin", null), person("e-hr", "Harish", null), person("e-hra", "Hema", "plant-a"), person("e-mgr", "Mohan", "plant-a"),
        person("e-ea", "Asha", "plant-a", { managerId: "e-mgr", phone: "9876501234" }), person("e-eb", "Bharat", "plant-b"),
        person("w-a", "Wasim", "plant-a", { employmentType: "CONTRACT" }), person("w-b", "Vikram", "plant-b", { employmentType: "CONTRACT" }),
      ],
    });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-admin2", "ADMIN"), user("u-hr", "HR"), user("u-hra", "HR"), user("u-mgr", "MANAGER"), user("u-ea", "EMPLOYEE"), user("u-eb", "EMPLOYEE"), user("u-p1", "CONTRACTOR")] });
    await db.userPlantAccess.create({ data: { userId: "u-hra", locationId: "plant-a" } });
    await db.contractor.create({ data: { id: "p1", companyId: "c", name: "Shakti Manpower", licenseNo: "CLRA/GJ/1", userId: "u-p1" } });
    await db.contractor.create({ data: { id: "p2", companyId: "c", name: "Other Manpower" } });
    // Supplier invoice months: roster first (the roster period guard refuses writes once payroll exists).
    for (const month of ["2026-10", "2026-11"]) {
      await db.contractorWorker.createMany({ data: ["w-a", "w-b"].map((employeeId) => ({ contractorId: "p1", employeeId, name: employeeId, date: new Date(`${month}-01T00:00:00.000Z`) })) });
      const run = await db.payrollRun.create({ data: { companyId: "c", month } });
      await db.payslip.createMany({ data: ["w-a", "w-b"].map((employeeId) => ({ payrollRunId: run.id, employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 15000, totalDeductions: 1000, netPay: 14000, componentsJson: {} })) });
    }
  }, 240_000);

  afterAll(async () => {
    for (const [key, value] of [["COMPANY_GSTIN", env.gstin], ["COMPANY_STATE_CODE", env.state], ["DOCUMENT_KEY_HEX", env.key]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    // The pg driver adapter can keep the losing connection of the concurrent
    // Serializable approval test checked out, so pool.end() would wait forever;
    // bound it (embedded Postgres' fast stop closes any connection left).
    await Promise.race([db?.$disconnect(), new Promise((resolve) => setTimeout(resolve, 5_000))]);
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("drops the no-op supplier invoice period trigger (audit D12)", async () => {
    const rows = await db.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM pg_trigger WHERE tgname = 'invoice_period_guard'`;
    expect(Number(rows[0].n)).toBe(0);
  });

  it("client invoices follow invoices.view, and the page learns what the caller may do", async () => {
    const manager = await call(MGR, listInvoices, "GET", "/api/invoices");
    expect(manager.status).toBe(200);
    expect(manager.body.access).toEqual({ manage: false, tally: false, reconcile: false });
    expect((await call(HR, listInvoices, "GET", "/api/invoices")).body.access).toEqual({ manage: true, tally: true, reconcile: false });
    expect((await call(ADMIN, listInvoices, "GET", "/api/invoices")).body.access.reconcile).toBe(true);
    expect((await call(EMP_A, listInvoices, "GET", "/api/invoices")).status).toBe(403);
    await db.rolePermission.create({ data: { companyId: "c", role: "MANAGER", permission: "invoices.view", scope: "NONE" } });
    try {
      expect((await call(MGR, listInvoices, "GET", "/api/invoices")).status).toBe(403);
      expect((await call(MGR, listClients, "GET", "/api/clients")).status).toBe(403);
    } finally {
      await db.rolePermission.deleteMany({ where: { companyId: "c", role: "MANAGER", permission: "invoices.view" } });
    }
    expect((await call(MGR, listClients, "GET", "/api/clients")).status).toBe(200);
  });

  it("the roster shows and accepts only employees of the caller's plants", async () => {
    const all = await call(HR, roster, "GET", "/api/contractors?id=p1&month=2026-11");
    expect(all.status, JSON.stringify(all.body)).toBe(200);
    expect(all.body.workers.map((w: { code: string }) => w.code).sort()).toEqual(["W-A", "W-B"]);
    expect(all.body.canManageLogins).toBe(true);
    const limited = await call(HRA, roster, "GET", "/api/contractors?id=p1&month=2026-11");
    expect(limited.body.workers.map((w: { code: string }) => w.code)).toEqual(["W-A"]);
    expect((await call(HRA, rosterAction, "POST", "/api/contractors", { action: "assign", id: "p2", month: "2026-12", code: "W-B" })).status).toBe(404);
    expect((await call(HRA, rosterAction, "POST", "/api/contractors", { action: "assign", id: "p2", month: "2026-12", code: "W-A" })).status).toBe(200);
    expect((await call(MGR, roster, "GET", "/api/contractors?month=2026-11")).status).toBe(403);
  });

  it("HR manages provider logins through contractors.manage (create, disable, remove)", async () => {
    const created = await call(HR, loginAction, "POST", "/api/contractors/account", { action: "create", id: "p2", email: "other.provider@example.test" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    expect(created.body.temporaryPassword).toBeTruthy();
    expect((await call(HR, toggleLogin, "PATCH", "/api/contractors/account", { id: "p2", active: false })).status).toBe(200);
    expect((await call(HR, dropLogin, "DELETE", "/api/contractors/account?id=p2")).status).toBe(200); // was ADMIN-only
    expect((await db.contractor.findUnique({ where: { id: "p2" } }))?.userId).toBeNull();
    expect((await call(MGR, loginAction, "POST", "/api/contractors/account", { action: "reset", id: "p1" })).status).toBe(403);
    await db.rolePermission.create({ data: { companyId: "c", role: "HR", permission: "contractors.manage", scope: "PLANT" } });
    try {
      expect((await call(HR, loginAction, "POST", "/api/contractors/account", { action: "reset", id: "p1" })).status).toBe(403);
      expect((await call(HR, roster, "GET", "/api/contractors?month=2026-11")).body.canManageLogins).toBe(false);
    } finally {
      await db.rolePermission.deleteMany({ where: { companyId: "c", role: "HR", permission: "contractors.manage" } });
    }
  });

  it("supplier invoice GST follows the company state, and a second approval for the month needs the supplementary flag (audit M12)", async () => {
    const create = (number: string, month: string, extra: object = {}) => call(HR, supplierInvoice, "POST", "/api/contractors/invoices", { action: "create", contractorId: "p1", month, number, date: `${month}-28`, taxable: 1000, gst: 0, ...extra });
    const mh = await create("INV-MH", "2026-11", { gst: 180, supplierGstin: MH });
    expect(mh.status).toBe(409);
    expect(mh.body.error).toMatch(/state 27.*state 24/);
    expect((await create("INV-1", "2026-11", { gst: 180, supplierGstin: GJ })).status).toBe(200);
    expect((await create("INV-2", "2026-11")).status).toBe(200);
    const audit = await db.auditLog.findFirst({ where: { action: "SUPPLIER_INVOICE_CREATE", metaJson: { path: ["supplierGstin"], equals: GJ } } });
    expect(audit).not.toBeNull();

    const list = await call(HR, supplierInvoices, "GET", "/api/contractors/invoices?month=2026-11&id=p1");
    const id = (n: string) => list.body.invoices.find((i: { number: string }) => i.number === n).id as string;
    const review = (who: Who, invoice: string, extra: object = {}) => call(who, supplierInvoice, "POST", "/api/contractors/invoices", { action: "review", id: invoice, approve: true, note: "Checked", ...extra });
    expect((await review(HRA, id("INV-1"))).status).toBe(403); // plant-limited: whole-provider action
    expect((await review(ADMIN, id("INV-1"))).status).toBe(200);
    const second = await review(ADMIN, id("INV-2"));
    expect(second.status).toBe(409);
    expect(second.body.error).toMatch(/INV-1 is already approved/);
    expect((await review(ADMIN, id("INV-2"), { supplementary: true })).status).toBe(200);
    // Paying out needs finance.pay (administrators by default), not just contractors.manage.
    const paidOn = (await companyDay("c")).toISOString().slice(0, 10);
    const pay = (who: Who) => call(who, supplierInvoice, "POST", "/api/contractors/invoices", { action: "pay", id: id("INV-1"), reference: "NEFT-INV1", paidOn });
    expect((await pay(HR)).status).toBe(403);
    expect((await pay(ADMIN)).status).toBe(200);

    // Two reviewers approving two bills of one month at once: exactly one wins.
    expect((await create("INV-3", "2026-10")).status).toBe(200);
    expect((await create("INV-4", "2026-10")).status).toBe(200);
    const october = await call(HR, supplierInvoices, "GET", "/api/contractors/invoices?month=2026-10&id=p1");
    const ids = october.body.invoices.filter((i: { month: string }) => i.month.startsWith("2026-10")).map((i: { id: string }) => i.id);
    const results = await Promise.all(ids.map((invoice: string) => review(ADMIN, invoice)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await db.supplierInvoice.count({ where: { contractorId: "p1", month: new Date("2026-10-01"), status: "APPROVED" } })).toBe(1);

    // A plant-limited user sees per-employee reconciliation of its plants only.
    const limited = await call(HRA, supplierInvoices, "GET", "/api/contractors/invoices?month=2026-11&id=p1");
    const reconciled = limited.body.invoices.find((i: { number: string }) => i.number === "INV-1").reconciled;
    expect(reconciled.map((r: { employeeId: string }) => r.employeeId)).toEqual(["w-a"]);
  });

  it("finance reviewers act within their plants; petty cash needs company-wide access", async () => {
    expect((await call(EMP_A, finance, "POST", "/api/finance", { action: "expense", category: "Travel", reason: "Bus", amount: 50, date: "2026-12-01" })).status).toBe(200);
    expect((await call(EMP_B, finance, "POST", "/api/finance", { action: "expense", category: "Travel", reason: "Taxi", amount: 70, date: "2026-12-01" })).status).toBe(200);
    expect((await call(P1, finance, "POST", "/api/finance", { action: "expense", category: "x", reason: "y", amount: 1, date: "2026-12-01" })).status).toBe(403);
    const claimOf = async (employeeId: string) => (await db.expenseClaim.findFirstOrThrow({ where: { employeeId } })).id;

    const limited = await call(HRA, financeList, "GET", "/api/finance");
    expect(limited.status).toBe(200);
    expect(limited.body.expenses.map((e: { employee: { employeeCode: string } }) => e.employee.employeeCode)).toEqual(["E-EA"]);
    expect(limited.body.admin).toBe(false);
    expect(limited.body.cash).toEqual([]);
    const reviewClaim = async (who: Who, employeeId: string) => call(who, finance, "POST", "/api/finance", { action: "review", type: "expense", id: await claimOf(employeeId), note: "Ok", approve: true });
    expect((await reviewClaim(HRA, "e-eb")).status).toBe(409);
    expect((await reviewClaim(MGR, "e-ea")).status).toBe(403);
    expect((await reviewClaim(HRA, "e-ea")).status).toBe(200);
    expect((await call(HRA, finance, "POST", "/api/finance", { action: "cash", category: "Office", reason: "Tea", amount: 10, date: "2026-12-01", voucher: "V1", direction: "IN" })).status).toBe(403);

    const full = await call(HR, financeList, "GET", "/api/finance");
    expect(full.body.expenses).toHaveLength(2);
    expect(full.body.admin).toBe(true);
    expect(full.body.payments).toBe(false);
    expect((await call(HR, finance, "POST", "/api/finance", { action: "cash", category: "Office", reason: "Tea", amount: 10, date: "2026-12-01", voucher: "V1", direction: "IN" })).status).toBe(200);
    const own = await call(EMP_B, financeList, "GET", "/api/finance");
    expect(own.body.expenses.map((e: { reason: string }) => e.reason)).toEqual(["Taxi"]);
    expect(own.body.expenses[0].canReview).toBe(false);
  });

  it("licence and challan proofs go through the documents API and show on the compliance views", async () => {
    const lic = await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "PF_CODE", number: "GJAHD0012345" });
    expect(lic.status).toBe(201);
    const uploaded = await upload(HR, { ownerKind: "CONTRACTOR", category: "Licence proof", contractorId: "p1", licenceId: lic.body.licence.id });
    expect(uploaded.status, JSON.stringify(uploaded.body)).toBe(201);
    const docId = uploaded.body.id ?? uploaded.body.document?.id;
    expect(docId).toBeTruthy();
    const listed = await call(HR, listLicences, "GET", "/api/contractors/compliance/licences?contractorId=p1");
    expect(listed.body.licences.find((l: { id: string }) => l.id === lic.body.licence.id).documentId).toBe(docId);
    const overview = await call(HR, dashboard, "GET", "/api/contractors/compliance?contractorId=p1");
    expect(overview.body.rows[0].licences.find((l: { id: string }) => l.id === lic.body.licence.id).documentId).toBe(docId);

    const today = await companyDay("c", db);
    const month = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1)).toISOString().slice(0, 7);
    const challan = await call(P1, submitChallan, "POST", "/api/contractors/compliance/challans", { kind: "PF", month, amount: 1200, workerCount: 2, challanRef: "TRRN-1", paidOn: today.toISOString().slice(0, 10) });
    expect(challan.status, JSON.stringify(challan.body)).toBe(201);
    expect(challan.body.challan.documentId).toBeNull();
    const proof = await upload(P1, { ownerKind: "CONTRACTOR", category: "Challan proof", challanId: challan.body.challan.id });
    expect(proof.status, JSON.stringify(proof.body)).toBe(201);
    const portal = await call(P1, mine, "GET", "/api/contractors/compliance/mine");
    const proofId = proof.body.id ?? proof.body.document?.id;
    expect(portal.body.challans[0].documentId).toBe(proofId);
    expect(portal.body.licences.find((l: { id: string }) => l.id === lic.body.licence.id).documentId).toBe(docId);
    actAs(P1);
    expect((await getDocument(new Request(`http://localhost/api/documents?id=${proofId}`), undefined as never)).status).toBe(200);
  });

  it("a plant-limited user sees and edits licences of its own plants only", async () => {
    const other = await call(HR, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "CLRA_LICENCE", number: "CLRA/B/9", locationId: "plant-b", validTo: "2030-01-01", maxWorkers: 50 });
    expect(other.status).toBe(201);
    const limited = await call(HRA, listLicences, "GET", "/api/contractors/compliance/licences?contractorId=p1");
    expect(limited.body.licences.map((l: { number: string }) => l.number)).not.toContain("CLRA/B/9");
    expect(limited.body.licences.length).toBeGreaterThan(0); // company-wide licences stay visible
    const id = other.body.licence.id;
    expect((await call(HRA, editLicence, "PATCH", `/api/contractors/compliance/licences/${id}`, { number: "X-1" }, { params: Promise.resolve({ id }) })).status).toBe(404);
    expect((await call(HRA, addLicence, "POST", "/api/contractors/compliance/licences", { contractorId: "p1", kind: "CLRA_LICENCE", number: "CLRA/B/10", locationId: "plant-b", validTo: "2030-01-01", maxWorkers: 5 })).status).toBe(404);
  });

  it("only an administrator may push to an endpoint other than the saved one (audit L2)", async () => {
    const body = { from: "2026-12-01", to: "2026-12-10", endpoint: "http://192.168.1.50:9000" };
    const hr = await call(HR, tallySync, "POST", "/api/tally/sync", body);
    expect(hr.status).toBe(403);
    const admin = await call(ADMIN, tallySync, "POST", "/api/tally/sync", body);
    expect(admin.status).not.toBe(403); // passes the guard; nothing to push in the test data
  });

  it("the AI assistant pseudonymises people, follows plant scope and refuses provider logins", async () => {
    shared.ai.bodies.length = 0;
    shared.ai.reply = "[PERSON_1] needs a look.";
    const asked = await call(HRA, assistant, "POST", "/api/ai/assistant", { messages: [{ role: "user", content: "Tell me about Asha Kumar (E-EA), phone 9876501234" }] });
    expect(asked.status, JSON.stringify(asked.body)).toBe(200);
    const wire = JSON.stringify(shared.ai.bodies[0]);
    for (const secret of ["Asha", "E-EA", "9876501234"]) expect(wire).not.toContain(secret);
    // Plant A only: Hema, Mohan, Asha, Wasim.
    expect(wire).toContain("Active employees: 4");
    expect(wire).toContain("only the plants");
    const restored = String(asked.body.reply);
    expect(restored).not.toContain("[PERSON_");
    expect(restored).toMatch(/Kumar needs a look\./);

    expect((await call(MGR, chips, "GET", "/api/ai/assistant")).body.suggestions).toContain("What needs my approval?");
    expect((await call(EMP_A, chips, "GET", "/api/ai/assistant")).body.scope).toBe("personal");
    expect((await call(P1, chips, "GET", "/api/ai/assistant")).status).toBe(403);
    expect((await call(P1, assistant, "POST", "/api/ai/assistant", { messages: [{ role: "user", content: "hi" }] })).status).toBe(403);

    shared.ai.bodies.length = 0;
    shared.ai.reply = "fine";
    expect((await call(MGR, assistant, "POST", "/api/ai/assistant", { messages: [{ role: "user", content: "What needs my approval?" }] })).status).toBe(200);
    expect(JSON.stringify(shared.ai.bodies[0])).toContain("Pending approvals for my team");
  });
});
