import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import EmbeddedPostgres from "embedded-postgres";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "hr", companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as LIST, POST } from "../src/app/api/compliance/filings/route";
import { GET as DOWNLOAD, PATCH } from "../src/app/api/compliance/filings/[id]/route";

const URL_BASE = "http://localhost/api/compliance/filings";
const req = (method: string, body?: unknown, path = "") => new Request(`${URL_BASE}${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
const as = (sub: string, role = "HR") => { shared.sub = sub; shared.role = role; };
const json = async (res: Response) => ({ status: res.status, body: await res.json() });
const generate = async (body: Record<string, unknown>) => json(await POST(req("POST", body), undefined));
const list = async (query = "") => json(await LIST(req("GET", undefined, query), undefined));
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const download = (id: string) => DOWNLOAD(req("GET", undefined, `/${id}`), ctx(id));
const act = async (id: string, body: Record<string, unknown>) => json(await PATCH(req("PATCH", body, `/${id}`), ctx(id)));

const lines = (pf: number, esi: number, pt: number) => [
  { code: "BASIC", name: "Basic", type: "EARNING", amount: 10000 },
  ...(pf ? [{ code: "PF", name: "PF", type: "DEDUCTION", amount: pf }] : []),
  ...(esi ? [{ code: "ESI", name: "ESI", type: "DEDUCTION", amount: esi }] : []),
  ...(pt ? [{ code: "PT", name: "PT", type: "DEDUCTION", amount: pt }] : []),
];

describe("statutory filings (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-filings-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,country,"updatedAt") VALUES ('c','Company','C','IN',now()), ('other','Other','O','IN',now())`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });

    const db = shared.db;
    await db.location.createMany({ data: [
      { id: "mh1", companyId: "c", name: "Pune", state: "MH" },
      { id: "mh2", companyId: "c", name: "Nashik", state: "MH" },
      { id: "ka1", companyId: "c", name: "Bengaluru", state: "KA" },
    ] });
    for (const [id, role] of [["hr", "HR"], ["admin", "ADMIN"], ["emp", "EMPLOYEE"], ["plant-hr", "HR"]] as const) {
      await db.user.create({ data: { id, email: `${id}@example.test`, passwordHash: "x", role, companyId: "c" } });
    }
    await db.userPlantAccess.create({ data: { userId: "plant-hr", locationId: "ka1" } });
    const employees = [
      { id: "e1", employeeCode: "E1", firstName: "Asha", lastName: "Rao", uanNumber: "100200300400", esiNumber: "1122334455", locationId: "mh1", gender: "FEMALE" as const },
      { id: "e2", employeeCode: "E2", firstName: "Bala", lastName: "K", uanNumber: null, esiNumber: "1122334466", locationId: "mh2", gender: "MALE" as const },
      { id: "e3", employeeCode: "E3", firstName: "Chitra", lastName: "S", uanNumber: "100200300401", esiNumber: null, locationId: "ka1", gender: "FEMALE" as const },
    ];
    for (const e of employees) {
      await db.employee.create({ data: { ...e, companyId: "c", email: `${e.id}@example.test`, dateOfJoining: new Date("2020-01-01"), dateOfBirth: new Date("1990-01-01") } });
    }
    const run = await db.payrollRun.create({ data: { id: "run-locked", companyId: "c", month: "2026-04", status: "LOCKED", processedById: "hr", approvedById: "admin", approvedAt: new Date("2026-05-02"),
      totalsJson: { settingsSnapshot: { payrollRules: { workingDaysPerMonth: 26, pfEmployeeRate: 12, pfWageCeiling: 15000, esiEmployeeRate: 0.75, esiGrossCeiling: 21000, ptAnnualSlabs: [{ from: 0, to: 10000, monthly: 0 }, { from: 10000, to: 999999, monthly: 200 }] } } } } });
    const slip = (employeeId: string, gross: number, pf: number, esi: number, pt: number) => db.payslip.create({ data: {
      payrollRunId: run.id, employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: gross, totalDeductions: pf + esi + pt, netPay: gross - pf - esi - pt,
      componentsJson: { lines: lines(pf, esi, pt), inputs: { basic: 10000, components: [] } } as never,
    } });
    await slip("e1", 20000, 1200, 150, 200);
    await slip("e2", 20000, 1200, 150, 200);
    await slip("e3", 18000, 1200, 135, 200);
    await db.payrollRun.create({ data: { id: "run-completed", companyId: "c", month: "2026-05", status: "COMPLETED", processedById: "hr" } });
    // A published PT rule for MH (test numbers, not statutory values).
    await db.statutoryRule.create({ data: { companyId: "c", kind: "PT", state: "MH", effectiveFrom: new Date("2026-01-01"), status: "PUBLISHED", version: 1, sourceRef: "Notification T-9 dated 2026-01-01", createdById: "hr",
      payloadJson: { slabs: [{ gender: "ALL", from: 0, to: 15000, amount: 0, monthOverrides: [] }, { gender: "ALL", from: 15000, to: null, amount: 200, monthOverrides: [] }] } } });
  }, 180_000);

  beforeEach(() => as("hr", "HR"));

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("refuses a calculated but unapproved run and a month without payroll", async () => {
    const res = await generate({ kind: "PF_ECR", month: "2026-05" });
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/calculated but not approved/);
    expect((await generate({ kind: "PF_ECR", month: "2026-06" })).status).toBe(404);
    expect(await shared.db.statutoryFiling.count()).toBe(0);
  });

  it("refuses users without compliance.filings.manage and plant-restricted users for company-wide returns", async () => {
    as("emp", "EMPLOYEE");
    expect((await generate({ kind: "PF_ECR", month: "2026-04" })).status).toBe(403);
    expect((await list()).status).toBe(403);
    expect(await shared.db.auditLog.count({ where: { action: "ACCESS_DENIED", userId: "emp" } })).toBeGreaterThan(0);
    as("plant-hr", "HR");
    expect((await generate({ kind: "PF_ECR", month: "2026-04" })).body.error).toMatch(/every plant/);
    // Restricted to one of two MH plants: no MH returns.
    expect((await generate({ kind: "PT_RETURN", month: "2026-04", state: "MH" })).status).toBe(403);
    // HR overridden to NONE loses access.
    await shared.db.rolePermission.create({ data: { companyId: "c", role: "HR", permission: "compliance.filings.manage", scope: "NONE" } });
    as("hr", "HR");
    expect((await generate({ kind: "PF_ECR", month: "2026-04" })).status).toBe(403);
    await shared.db.rolePermission.deleteMany({ where: { companyId: "c", permission: "compliance.filings.manage" } });
  });

  it("validates kind and state", async () => {
    expect((await generate({ kind: "TDS_24Q", month: "2026-04" })).status).toBe(400);
    expect((await generate({ kind: "PT_RETURN", month: "2026-04" })).body.error).toMatch(/state/);
    expect((await generate({ kind: "PF_ECR", month: "2026-04", state: "MH" })).body.error).toMatch(/company-wide/);
    expect((await generate({ kind: "PF_ECR", month: "April" })).status).toBe(400);
  });

  it("returns blocking errors and stores nothing when a PF member has no UAN", async () => {
    const res = await generate({ kind: "PF_ECR", month: "2026-04" });
    expect(res.status).toBe(422);
    expect(res.body.errors).toEqual(expect.arrayContaining([expect.objectContaining({ employeeCode: "E2", blocking: true })]));
    expect(await shared.db.statutoryFiling.count({ where: { kind: "PF_ECR" } })).toBe(0);
  });

  it("generates, downloads, supersedes, files and records the challan for a PF ECR", async () => {
    await shared.db.employee.update({ where: { id: "e2" }, data: { uanNumber: "100200300402" } });
    const first = await generate({ kind: "PF_ECR", month: "2026-04" });
    expect(first.status, JSON.stringify(first.body)).toBe(201);
    expect(first.body.filing).toMatchObject({ kind: "PF_ECR", period: "2026-04", state: null, status: "GENERATED", rowCount: 3, payrollRunId: "run-locked", fileName: "ECR_2026-04.txt" });
    expect(first.body.filing.content).toBeUndefined();
    expect(first.body.filing.totalsJson.rateSource.source).toBe("PAYROLL_RULES");

    const file = await download(first.body.filing.id);
    expect(file.status).toBe(200);
    expect(file.headers.get("content-type")).toMatch(/text\/plain/);
    expect(file.headers.get("content-disposition")).toBe('attachment; filename="ECR_2026-04.txt"');
    const text = await file.text();
    expect(createHash("sha256").update(text, "utf8").digest("hex")).toBe(first.body.filing.fileSha256);
    expect(text.split("\r\n")[0]).toBe("100200300400#~#Asha Rao#~#20000#~#10000#~#10000#~#10000#~#1200#~#833#~#367#~#0#~#0");

    // Regenerating a GENERATED return supersedes it in the same transaction.
    const second = await generate({ kind: "PF_ECR", month: "2026-04" });
    expect(second.status).toBe(201);
    expect(second.body.superseded).toBe(first.body.filing.id);
    expect((await shared.db.statutoryFiling.findUniqueOrThrow({ where: { id: first.body.filing.id } })).status).toBe("SUPERSEDED");
    const id = second.body.filing.id;

    expect((await act(id, { action: "file" })).body.filing).toMatchObject({ status: "FILED", filedById: "hr" });
    expect((await act(id, { action: "file" })).status).toBe(409);
    // A filed return is only replaced deliberately, with a reason.
    const refused = await generate({ kind: "PF_ECR", month: "2026-04" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(/already filed/);
    expect((await generate({ kind: "PF_ECR", month: "2026-04", supersedeFiled: true, reason: "short" })).status).toBe(400);

    expect((await act(id, { action: "challan", challanRef: "CRN123456", challanDate: "2099-01-01", amountPaid: 1000 })).body.error).toMatch(/future/);
    expect((await act(id, { action: "challan", challanRef: "CRN123456", challanDate: "2026-03-31", amountPaid: 1000 })).body.error).toMatch(/before the return period/);
    expect((await act(id, { action: "challan", challanRef: "CRN123456", challanDate: "2026-05-10", amountPaid: 0 })).status).toBe(400);
    const paid = await act(id, { action: "challan", challanRef: "CRN123456", challanDate: "2026-05-10", amountPaid: 7350.5 });
    expect(paid.status).toBe(200);
    expect(paid.body.filing).toMatchObject({ status: "PAID", challanRef: "CRN123456" });
    expect(Number(paid.body.filing.amountPaid)).toBe(7350.5);
    expect((await act(id, { action: "challan", challanRef: "CRN999", challanDate: "2026-05-10", amountPaid: 1 })).status).toBe(409);

    const replaced = await generate({ kind: "PF_ECR", month: "2026-04", supersedeFiled: true, reason: "Corrected EPF wages for E2 after review" });
    expect(replaced.status).toBe(201);
    expect(replaced.body.filing.notes).toMatch(/Replaces a paid return/);
    expect((await shared.db.statutoryFiling.findUniqueOrThrow({ where: { id } })).status).toBe("SUPERSEDED");
    expect(await shared.db.statutoryFiling.count({ where: { companyId: "c", kind: "PF_ECR", period: "2026-04", status: { not: "SUPERSEDED" } } })).toBe(1);

    // The database refuses a second current filing even if the route were bypassed.
    await expect(shared.db.statutoryFiling.create({ data: { companyId: "c", kind: "PF_ECR", period: "2026-04", fileName: "x", content: "x", fileSha256: "x", rowCount: 0, totalsJson: {}, generatedById: "hr" } })).rejects.toThrow();

    const audits = await shared.db.auditLog.findMany({ where: { entity: "StatutoryFiling" }, orderBy: { createdAt: "asc" } });
    expect(audits.map((a) => a.action)).toEqual([
      "STATUTORY_FILING_GENERATED", "STATUTORY_FILING_DOWNLOADED", "STATUTORY_FILING_GENERATED", "STATUTORY_FILING_FILED", "STATUTORY_FILING_PAID", "STATUTORY_FILING_GENERATED",
    ]);
    expect(audits[5].metaJson).toMatchObject({ supersededId: id, supersededStatus: "PAID", reason: "Corrected EPF wages for E2 after review" });
    // File contents (UANs, wages per member) never reach the audit log.
    expect(JSON.stringify(audits.map((a) => a.metaJson))).not.toMatch(/100200300400|Asha/);
  });

  it("generates an ESI return with blocking errors for a missing IP number", async () => {
    const blocked = await generate({ kind: "ESI_RETURN", month: "2026-04" });
    expect(blocked.status).toBe(422);
    expect(blocked.body.errors[0]).toMatchObject({ employeeCode: "E3", blocking: true });
    await shared.db.employee.update({ where: { id: "e3" }, data: { esiNumber: "1122334477" } });
    const res = await generate({ kind: "ESI_RETURN", month: "2026-04" });
    expect(res.status).toBe(201);
    expect(res.body.filing).toMatchObject({ rowCount: 3, fileName: "ESI_2026-04.csv" });
    const file = await download(res.body.filing.id);
    expect(file.headers.get("content-type")).toMatch(/text\/csv/);
    const bytes = Buffer.from(await file.arrayBuffer());
    // UTF-8 BOM so Excel reads names correctly; the hash covers the exact bytes served.
    expect([...bytes.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(res.body.filing.fileSha256);
    const text = bytes.toString("utf8");
    expect(text).toContain('"1122334455","Asha Rao","30","20000.00","0",""');
  });

  it("generates a state PT return from the published rule and skips LWF without a rule", async () => {
    const pt = await generate({ kind: "PT_RETURN", month: "2026-04", state: "mh" });
    expect(pt.status, JSON.stringify(pt.body)).toBe(201);
    expect(pt.body.filing).toMatchObject({ state: "MH", rowCount: 2, fileName: "PT_MH_2026-04.csv" });
    expect(pt.body.filing.totalsJson).toMatchObject({ employees: 2, taxDeducted: 400, rateSource: { source: "STATUTORY_RULE" } });
    expect(pt.body.filing.totalsJson.slabs[1]).toMatchObject({ employees: 2, taxDeducted: 400 });
    const ka = await generate({ kind: "PT_RETURN", month: "2026-04", state: "KA" });
    expect(ka.status).toBe(201);
    expect(ka.body.filing.totalsJson.rateSource.source).toBe("PAYROLL_RULES");
    expect(ka.body.errors.some((e: { message: string }) => /No published PT rule for KA/.test(e.message))).toBe(true);
    expect((await generate({ kind: "PT_RETURN", month: "2026-04", state: "GJ" })).status).toBe(422);
    const lwf = await generate({ kind: "LWF_RETURN", month: "2026-04", state: "MH" });
    expect(lwf.status).toBe(422);
    expect(lwf.body).toMatchObject({ skipped: true });
    expect(lwf.body.error).toMatch(/No published LWF rule for MH/);
  });

  it("lists filings, narrowed to fully accessible states for plant-restricted users", async () => {
    const all = await list("?period=2026-04");
    expect(all.status).toBe(200);
    expect(all.body.allPlants).toBe(true);
    expect(all.body.states).toEqual(["KA", "MH"]);
    expect(all.body.filings.every((f: { content?: string }) => f.content === undefined)).toBe(true);
    expect(all.body.filings.length).toBeGreaterThanOrEqual(6);
    expect(all.body.runs.map((r: { month: string }) => r.month)).toEqual(["2026-05", "2026-04"]);
    expect((await list("?kind=PT_RETURN")).body.filings).toHaveLength(2);
    expect((await list("?kind=NOPE")).status).toBe(400);

    as("plant-hr", "HR");
    const mine = await list();
    expect(mine.body.allPlants).toBe(false);
    expect(mine.body.states).toEqual(["KA"]);
    expect(mine.body.filings.map((f: { state: string }) => f.state)).toEqual(["KA"]);
    const pf = all.body.filings.find((f: { kind: string; status: string }) => f.kind === "PF_ECR" && f.status !== "SUPERSEDED");
    expect((await download(pf.id)).status).toBe(404);
    expect((await act(pf.id, { action: "file" })).status).toBe(404);
    // Generating KA is allowed: every KA plant is theirs.
    const regenerated = await generate({ kind: "PT_RETURN", month: "2026-04", state: "KA" });
    expect(regenerated.status).toBe(201);

    // Another company cannot see this company's filings.
    shared.companyId = "other"; as("admin", "ADMIN");
    expect((await list()).body.filings).toHaveLength(0);
    expect((await download(pf.id)).status).toBe(404);
    shared.companyId = "c";
  });
});
