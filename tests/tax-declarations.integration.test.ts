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
 * Tax declarations, the TDS register and the payroll tax context against a
 * real embedded PostgreSQL (real migrations). Auth is mocked at the session
 * boundary.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as getDeclarations, POST as actDeclaration, PUT as saveDeclaration } from "../src/app/api/tax/declarations/route";
import { GET as getRegister } from "../src/app/api/tax/register/route";
import { employeeTaxContext, fyOf, monthlyTds } from "../src/lib/income-tax";
import { getCompanySettings } from "../src/lib/attendance";
import { dateOnlyInTimeZone } from "../src/lib/utils";

const send = (method: string, path: string, data?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: data === undefined ? undefined : JSON.stringify(data) });
type Who = { sub: string; role: string; employeeId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN", employeeId: "e-admin" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_PLANT_B: Who = { sub: "u-hrb", role: "HR", employeeId: "e-hrb" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-emp" };
const EMP2: Who = { sub: "u-emp2", role: "EMPLOYEE", employeeId: "e-emp2" };
const as = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = "c"; };

const get = (query = "") => getDeclarations(send("GET", `/api/tax/declarations${query}`), undefined);
const put = (body: unknown) => saveDeclaration(send("PUT", "/api/tax/declarations", body), undefined);
const act = (body: unknown) => actDeclaration(send("POST", "/api/tax/declarations", body), undefined);

// Test-only numbers: arbitrary values, not statutory rates.
const OLD_RULE = {
  regime: "OLD", slabs: [{ upto: 250_000, rate: 0 }, { upto: 500_000, rate: 5 }, { upto: null, rate: 20 }],
  standardDeduction: 50_000, rebateLimit: 0, rebateMarginalRelief: false, cessRate: 4,
  sectionCaps: [{ section: "80C", limit: 150_000 }, { section: "80D", limit: 25_000 }, { section: "HRA", limit: null }],
};

describe("tax declarations", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let fy: string;
  let month: string;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-tax-decl-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    const client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.end();
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }] });
    await db.location.createMany({ data: [{ id: "loc-a", companyId: "c", name: "Plant A" }, { id: "loc-b", companyId: "c", name: "Plant B" }] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrb", "HR"), user("u-emp", "EMPLOYEE"), user("u-emp2", "EMPLOYEE")] });
    const employee = (id: string, userId: string | null, locationId: string | null) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), userId, locationId, baseSalary: 60_000, panNumber: "ABCDE1234F" });
    await db.employee.createMany({ data: [employee("e-admin", "u-admin", "loc-a"), employee("e-hr", "u-hr", "loc-a"), employee("e-hrb", "u-hrb", "loc-b"), employee("e-emp", "u-emp", "loc-a"), employee("e-emp2", "u-emp2", "loc-a")] });
    await db.userPlantAccess.create({ data: { userId: "u-hrb", locationId: "loc-b" } });
    const today = dateOnlyInTimeZone(new Date(), (await getCompanySettings("c")).timezone);
    month = today.toISOString().slice(0, 7);
    fy = fyOf(month);
  }, 180_000);

  beforeEach(() => as(ADMIN));

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("saves, submits, verifies and locks the regime until HR reopens", async () => {
    as(EMP);
    let res = await get();
    expect(res.status).toBe(200);
    let body = await res.json();
    expect(body).toMatchObject({ fy, declaration: null, editable: true });
    // No published OLD-regime rule: no estimate, a clear instruction instead.
    expect(body.estimate.OLD).toMatchObject({ available: false });
    expect(body.estimate.OLD.message).toMatch(/Publish one/);
    expect(body.estimate.NEW).toMatchObject({ available: true, source: "company payroll settings" });

    res = await put({ fy, regime: "OLD", items: [{ section: "80C", declared: 200_000 }, { section: "80D", declared: 20_000, label: "Parents" }], previousEmployer: null });
    expect(res.status).toBe(200);
    body = await res.json();
    expect(body.declaration).toMatchObject({ status: "DRAFT", regime: "OLD", declaredTotal: 220_000 });
    expect((await put({ fy, regime: "OLD", items: [{ section: "80Z", declared: 1 }] })).status).toBe(400);
    // Proof must be the employee's own document.
    await shared.db.document.create({ data: { id: "doc-other", employeeId: "e-emp2", name: "x", category: "x", fileUrl: "/x", mime: "application/pdf", encrypted: Buffer.from("x") } });
    expect((await put({ fy, regime: "OLD", items: [{ section: "80C", declared: 1, documentId: "doc-other" }] })).status).toBe(400);

    // Submitting needs nobody else; employees cannot verify.
    res = await act({ action: "submit", fy });
    expect(res.status).toBe(200);
    const id = (await res.json()).declaration.id;
    expect((await put({ fy, regime: "NEW", items: [] })).status).toBe(409);
    expect((await act({ action: "verify", id, items: [{ verified: 1 }, { verified: 1 }] })).status).toBe(403);
    expect(await shared.db.notification.count({ where: { userId: "u-hr", link: "/tax?view=verify" } })).toBe(1);

    as(HR);
    body = await (await get("?view=all")).json();
    expect(body.declarations.map((d: { id: string }) => d.id)).toContain(id);
    expect(body.declarations.find((d: { id: string }) => d.id === id).employee.pan).toBe("XXXXXX234F");
    expect((await act({ action: "verify", id, items: [{ verified: 1 }] })).status).toBe(400);
    expect((await act({ action: "verify", id, items: [{ verified: 250_000 }, { verified: 1 }] })).status).toBe(400);
    res = await act({ action: "verify", id, items: [{ verified: 180_000 }, { verified: 20_000 }], remarks: "Receipts checked" });
    expect(res.status).toBe(200);
    expect((await res.json()).declaration).toMatchObject({ status: "VERIFIED", verifiedTotal: 200_000 });
    expect((await act({ action: "reject", id, remarks: "Too late" })).status).toBe(409);

    as(EMP);
    res = await put({ fy, regime: "NEW", items: [] });
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/ask HR to reopen/);

    as(HR);
    expect((await act({ action: "reopen", id, reason: "no" })).status).toBe(400);
    expect((await act({ action: "reopen", id, reason: "Employee wants the new regime" })).status).toBe(200);
    const audit = await shared.db.auditLog.findFirst({ where: { entityId: id, action: "TAX_DECLARATION_REOPENED" } });
    expect(audit?.metaJson).toMatchObject({ regimeUnlocked: true, reason: "Employee wants the new regime" });

    as(EMP);
    res = await put({ fy, regime: "NEW", items: [] });
    expect(res.status).toBe(200);
    expect((await res.json()).declaration).toMatchObject({ regime: "NEW", status: "DRAFT", verifiedTotal: 0 });
    const saved = await shared.db.auditLog.findFirst({ where: { entityId: id, action: "TAX_DECLARATION_SAVED" }, orderBy: { createdAt: "desc" } });
    expect(saved?.metaJson).toMatchObject({ regimeChanged: true });
  });

  it("keeps HR inside their plants and away from their own declaration", async () => {
    as(HR);
    expect((await put({ fy, regime: "NEW", items: [{ section: "80C", declared: 10 }] })).status).toBe(200);
    const own = (await (await act({ action: "submit", fy })).json()).declaration.id;
    expect((await act({ action: "verify", id: own, items: [{ verified: 10 }] })).status).toBe(403);
    as(ADMIN);
    expect((await act({ action: "verify", id: own, items: [{ verified: 10 }] })).status).toBe(200);

    // HR limited to plant B does not see plant A declarations.
    as(HR_PLANT_B);
    const list = await (await get("?view=all")).json();
    expect(list.declarations).toEqual([]);
    expect((await act({ action: "reopen", id: own, reason: "Not my plant at all" })).status).toBe(404);
    expect((await get(`?id=${own}`)).status).toBe(404);
    as(EMP2);
    expect((await get("?view=all")).status).toBe(403);
    expect((await get(`?id=${own}`)).status).toBe(403);
  });

  it("feeds payroll the verified deductions, previous employer and year-to-date pay", async () => {
    const start = Number(fy.slice(0, 4));
    await shared.db.statutoryRule.create({
      data: { companyId: "c", kind: "TDS", state: null, effectiveFrom: new Date(Date.UTC(start, 3, 1)), effectiveTo: new Date(Date.UTC(start + 1, 2, 31)), payloadJson: OLD_RULE, sourceRef: "Test schedule 1 of 2030", status: "PUBLISHED", version: 1, createdById: "u-hr", reviewedById: "u-admin", publishedById: "u-admin" },
    });
    await shared.db.taxDeclaration.create({
      data: {
        companyId: "c", employeeId: "e-emp2", fy, regime: "OLD", status: "VERIFIED",
        itemsJson: [{ section: "80C", declared: 200_000, verified: 190_000 }, { section: "80D", declared: 40_000, verified: 40_000 }, { section: "80E", declared: 9_000, verified: 9_000 }],
        previousEmployerJson: { income: 100_000, tds: 5_000 }, declaredTotal: 249_000, verifiedTotal: 239_000,
      },
    });
    const apr = `${start}-04`, may = `${start}-05`;
    await shared.db.payrollRun.createMany({ data: [{ id: "run-apr", companyId: "c", month: apr, status: "LOCKED" }, { id: "run-may", companyId: "c", month: may, status: "DRAFT" }] });
    const slip = (runId: string, tds: number) => ({
      payrollRunId: runId, employeeId: "e-emp2", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 60_000, totalDeductions: tds + 1000, netPay: 59_000 - tds,
      componentsJson: { lines: [{ code: "BASIC", type: "EARNING", amount: 60_000 }, { code: "LOP", type: "DEDUCTION", amount: 1_000 }, { code: "TDS", type: "DEDUCTION", amount: tds }] },
    });
    await shared.db.payslip.createMany({ data: [slip("run-apr", 2_500), slip("run-may", 9_999)] });

    const later = `${start}-06`;
    const ctx = await employeeTaxContext(shared.db, "c", "e-emp2", later);
    expect(ctx).toMatchObject({ regime: "OLD", declarationStatus: "VERIFIED", deductions: 175_000, previousEmployerIncome: 100_000, previousEmployerTds: 5_000, ytdGross: 59_000, ytdTds: 2_500, fy });
    expect(ctx.source).toMatch(/Published TDS rule v1 \(Test schedule 1 of 2030\); verified declaration/);
    expect(ctx.rules?.sectionCaps).toEqual({ "80C": 150_000, "80D": 25_000, HRA: true });
    const tds = monthlyTds({ rules: ctx.rules!, projectedAnnualGross: ctx.ytdGross + 59_000 * 10, deductions: ctx.deductions, previousEmployerIncome: ctx.previousEmployerIncome, previousEmployerTds: ctx.previousEmployerTds, tdsDeductedSoFar: ctx.ytdTds, monthsRemainingIncludingThis: 10 });
    // Taxable 649,000 + 100,000 - 50,000 - 175,000 = 524,000 -> 12,500 + 4,800 = 17,300 + 4% cess = 17,992; less 7,500 paid over 10 months.
    expect(tds).toBe(1_049);

    // Without a declaration the regime is NEW and the company settings apply.
    const fallback = await employeeTaxContext(shared.db, "c", "e-hrb", later);
    expect(fallback).toMatchObject({ regime: "NEW", declarationStatus: null, deductions: 0, ytdGross: 0 });
    expect(fallback.source).toMatch(/^company payroll settings/);

  });

  it("lists the TDS register with monthly figures and exports it as CSV", async () => {
    as(EMP);
    expect((await getRegister(send("GET", `/api/tax/register?fy=${fy}`), undefined)).status).toBe(403);
    as(HR);
    const res = await getRegister(send("GET", `/api/tax/register?fy=${fy}`), undefined);
    expect(res.status).toBe(200);
    const body = await res.json();
    const row = body.rows.find((r: { employee: { id: string } }) => r.employee.id === "e-emp2");
    expect(row).toMatchObject({ regime: "OLD", declarationStatus: "VERIFIED", totals: { gross: 60_000, taxable: 59_000, tds: 2_500 } });
    expect(row.months[0]).toMatchObject({ gross: 60_000, taxable: 59_000, tds: 2_500, status: "LOCKED" });
    // The DRAFT May run does not count.
    expect(row.months[1]).toMatchObject({ tds: null });
    expect(typeof row.projectedTax === "number" || row.projectedTax === null).toBe(true);
    expect(row.employee.pan).toBe("XXXXXX234F");

    const csv = await getRegister(send("GET", `/api/tax/register?fy=${fy}&format=csv`), undefined);
    expect(csv.headers.get("content-type")).toMatch(/text\/csv/);
    const bytes = new Uint8Array(await csv.arrayBuffer());
    expect([...bytes.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    const text = new TextDecoder().decode(bytes);
    expect(text).toMatch(/"Employee code","Name","PAN"/);
    expect(text).toContain('"E-EMP2"');

    as(HR_PLANT_B);
    expect((await (await getRegister(send("GET", `/api/tax/register?fy=${fy}`), undefined)).json()).rows).toEqual([]);
  });
});
