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
 * PF, ESI and PT returns for one establishment code (plants grouped by their
 * Location codes), against a real embedded PostgreSQL.
 */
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
type Problem = { message: string; blocking: boolean };
const messages = (errors: Problem[]) => errors.map((e) => e.message).join("\n");

const PF_A = "MHPUN0000001";
const PF_B = "MHNSK0000002";
const ESI_X = "11000000000000001";
const PT_R1 = "27000000001P";

describe("statutory returns per establishment (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-establishment-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, initdbFlags: ["--encoding=UTF8", "--locale=C"], onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,country,"updatedAt") VALUES ('c','Company','C','IN',now()), ('one','One code','O','IN',now())`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });

    const db = shared.db;
    await db.location.createMany({ data: [
      { id: "pune", companyId: "c", name: "Pune", state: "MH", pfEstablishmentCode: PF_A, esiEmployerCode: ESI_X, ptRegistrationNo: PT_R1 },
      { id: "nashik", companyId: "c", name: "Nashik", state: "MH", pfEstablishmentCode: PF_B, esiEmployerCode: ESI_X },
      { id: "blr", companyId: "c", name: "Bengaluru", state: "KA", pfEstablishmentCode: PF_A },
      { id: "office", companyId: "c", name: "Office", state: "KA" },
      // A company whose two plants share one PF code.
      { id: "o1", companyId: "one", name: "Plant 1", state: "GJ", pfEstablishmentCode: "GJAHD0000009" },
      { id: "o2", companyId: "one", name: "Plant 2", state: "GJ", pfEstablishmentCode: "GJAHD0000009" },
    ] });
    for (const [id, role, companyId] of [["hr", "HR", "c"], ["admin", "ADMIN", "c"], ["pune-hr", "HR", "c"], ["a-hr", "HR", "c"], ["one-hr", "HR", "one"]] as const) {
      await db.user.create({ data: { id, email: `${id}@example.test`, passwordHash: "x", role, companyId } });
    }
    await db.userPlantAccess.createMany({ data: [{ userId: "pune-hr", locationId: "pune" }, { userId: "a-hr", locationId: "pune" }, { userId: "a-hr", locationId: "blr" }] });
    const employees = [
      { id: "e1", companyId: "c", employeeCode: "E1", locationId: "pune" },
      { id: "e2", companyId: "c", employeeCode: "E2", locationId: "nashik" },
      { id: "e3", companyId: "c", employeeCode: "E3", locationId: "blr" },
      { id: "e4", companyId: "c", employeeCode: "E4", locationId: "office" },
      { id: "o-e1", companyId: "one", employeeCode: "E1", locationId: "o1" },
      { id: "o-e2", companyId: "one", employeeCode: "E2", locationId: "o2" },
    ];
    let n = 0;
    for (const e of employees) {
      n++;
      await db.employee.create({ data: { ...e, firstName: `First${n}`, lastName: "Person", email: `${e.id}@example.test`, gender: "FEMALE", uanNumber: `1002003004${String(n).padStart(2, "0")}`, esiNumber: `11223344${String(n).padStart(2, "0")}`, dateOfJoining: new Date("2020-01-01"), dateOfBirth: new Date("1990-01-01") } });
    }
    const snapshot = { settingsSnapshot: { payrollRules: { workingDaysPerMonth: 26, pfEmployeeRate: 12, pfWageCeiling: 15000, esiEmployeeRate: 0.75, esiGrossCeiling: 21000, ptAnnualSlabs: [{ from: 0, to: 10000, monthly: 0 }, { from: 10000, to: 999999, monthly: 200 }] } } };
    for (const companyId of ["c", "one"]) {
      const run = await db.payrollRun.create({ data: { id: `run-${companyId}`, companyId, month: "2026-04", status: "LOCKED", processedById: companyId === "c" ? "hr" : "one-hr", approvedById: "admin", approvedAt: new Date("2026-05-02"), totalsJson: snapshot } });
      for (const e of employees.filter((x) => x.companyId === companyId)) {
        await db.payslip.create({ data: {
          payrollRunId: run.id, employeeId: e.id, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20000, totalDeductions: 1550, netPay: 18450,
          componentsJson: { lines: [{ code: "BASIC", type: "EARNING", amount: 10000 }, { code: "PF", type: "DEDUCTION", amount: 1200 }, { code: "ESI", type: "DEDUCTION", amount: 150 }, { code: "PT", type: "DEDUCTION", amount: 200 }], inputs: { basic: 10000, components: [] } } as never,
        } });
      }
    }
  }, 180_000);

  beforeEach(() => { shared.companyId = "c"; as("hr", "HR"); });

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("lists the establishments of each return and the plants without a code", async () => {
    const { status, body } = await list();
    expect(status).toBe(200);
    expect(body.establishments.PF_ECR.establishments).toEqual([
      { key: `#${PF_B}`, code: PF_B, state: null, plants: ["Nashik"], employees: 1 },
      { key: `#${PF_A}`, code: PF_A, state: null, plants: ["Bengaluru", "Pune"], employees: 2 },
    ]);
    expect(body.establishments.PF_ECR.unassigned).toEqual([{ state: null, plants: ["Office"], employees: 1 }]);
    expect(body.establishments.ESI_RETURN).toMatchObject({ label: "ESI employer code", establishments: [{ code: ESI_X, plants: ["Nashik", "Pune"], employees: 2 }], unassigned: [{ plants: ["Bengaluru", "Office"], employees: 2 }] });
    expect(body.establishments.PT_RETURN.establishments).toEqual([{ key: `MH#${PT_R1}`, code: PT_R1, state: "MH", plants: ["Pune"], employees: 1 }]);
    expect(body.establishments.PT_RETURN.unassigned).toEqual([{ state: "KA", plants: ["Bengaluru", "Office"], employees: 2 }, { state: "MH", plants: ["Nashik"], employees: 1 }]);
  });

  it("validates the establishment", async () => {
    expect((await generate({ kind: "PF_ECR", month: "2026-04", establishment: "AB#12" })).status).toBe(400);
    const unknown = await generate({ kind: "PF_ECR", month: "2026-04", establishment: "ZZZ999" });
    expect(unknown.status).toBe(422);
    expect(unknown.body.error).toMatch(/No plant has PF establishment code ZZZ999/);
    // The PT registration must belong to a plant in the chosen state.
    expect((await generate({ kind: "PT_RETURN", month: "2026-04", state: "KA", establishment: PT_R1 })).status).toBe(422);
    expect((await generate({ kind: "PF_ECR", month: "2026-04", state: "MH", establishment: PF_A })).body.error).toMatch(/company-wide/);
    expect(await shared.db.statutoryFiling.count()).toBe(0);
  });

  it("generates one PF ECR per establishment; both stay current; uncoded plants are warned about", async () => {
    const a = await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_A.toLowerCase() });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect(a.body.filing).toMatchObject({ kind: "PF_ECR", state: `#${PF_A}`, stateCode: null, establishment: PF_A, rowCount: 2, fileName: `ECR_${PF_A}_2026-04.txt`, locationId: null });
    expect(a.body.filing.totalsJson.establishment).toEqual({ code: PF_A, label: "PF establishment code", plants: ["Bengaluru", "Pune"] });
    expect(messages(a.body.errors)).toMatch(/1 employee\(s\) with a PF deduction are at plants with no PF establishment code \(Office\).*E4/);
    const text = await (await download(a.body.filing.id)).text();
    expect(text.trimEnd().split("\r\n").map((l) => l.split("#~#")[0])).toEqual(["100200300401", "100200300403"]);

    const b = await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_B });
    expect(b.status).toBe(201);
    expect(b.body.superseded).toBeNull();
    // A single plant carries this code, so the filing points at it.
    expect(b.body.filing).toMatchObject({ establishment: PF_B, rowCount: 1, locationId: "nashik" });
    expect(await shared.db.statutoryFiling.count({ where: { kind: "PF_ECR", status: { not: "SUPERSEDED" } } })).toBe(2);

    // Regenerating one establishment supersedes only that establishment.
    const again = await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_A });
    expect(again.body.superseded).toBe(a.body.filing.id);
    expect((await shared.db.statutoryFiling.findUniqueOrThrow({ where: { id: b.body.filing.id } })).status).toBe("GENERATED");

    // The database still allows one current return per establishment.
    await expect(shared.db.statutoryFiling.create({ data: { companyId: "c", kind: "PF_ECR", period: "2026-04", state: `#${PF_B}`, fileName: "x", content: "x", fileSha256: "x", rowCount: 0, totalsJson: {}, generatedById: "hr" } })).rejects.toThrow();

    const audit = await shared.db.auditLog.findFirstOrThrow({ where: { action: "STATUTORY_FILING_GENERATED", entityId: b.body.filing.id } });
    expect(audit.metaJson).toMatchObject({ kind: "PF_ECR", state: null, establishment: PF_B });
  });

  it("a whole-company return and establishment returns supersede each other; filed ones need a reason", async () => {
    const current = await shared.db.statutoryFiling.findMany({ where: { kind: "PF_ECR", status: "GENERATED" }, select: { id: true } });
    const whole = await generate({ kind: "PF_ECR", month: "2026-04" });
    expect(whole.status).toBe(201);
    expect(whole.body.filing).toMatchObject({ state: null, establishment: null, rowCount: 4, fileName: "ECR_2026-04.txt" });
    expect(whole.body.supersededIds.sort()).toEqual(current.map((c) => c.id).sort());
    expect(messages(whole.body.errors)).toMatch(/2 different PF establishment codes/);
    expect(await shared.db.statutoryFiling.count({ where: { kind: "PF_ECR", status: { not: "SUPERSEDED" } } })).toBe(1);

    // An establishment return replaces the combined one.
    const a = await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_A });
    expect(a.body.superseded).toBe(whole.body.filing.id);
    expect((await act(a.body.filing.id, { action: "file" })).status).toBe(200);

    const refused = await generate({ kind: "PF_ECR", month: "2026-04" });
    expect(refused.status).toBe(409);
    expect(refused.body.error).toMatch(new RegExp(`PF establishment code ${PF_A} return is already filed`));
    const replaced = await generate({ kind: "PF_ECR", month: "2026-04", supersedeFiled: true, reason: "Filing one combined ECR this month" });
    expect(replaced.status).toBe(201);
    expect(replaced.body.filing.notes).toBe(`Replaces a filed return (PF establishment code ${PF_A}): Filing one combined ECR this month`);
    expect((await shared.db.statutoryFiling.findUniqueOrThrow({ where: { id: a.body.filing.id } })).status).toBe("SUPERSEDED");
  });

  it("ESI: one code shared by two plants, and the combined return gets no establishment warning", async () => {
    const whole = await generate({ kind: "ESI_RETURN", month: "2026-04" });
    expect(whole.status).toBe(201);
    expect(messages(whole.body.errors)).not.toMatch(/establishment|employer code/);
    const x = await generate({ kind: "ESI_RETURN", month: "2026-04", establishment: ESI_X });
    expect(x.status).toBe(201);
    expect(x.body.filing).toMatchObject({ rowCount: 2, fileName: `ESI_${ESI_X}_2026-04.csv`, establishment: ESI_X });
    expect(x.body.superseded).toBe(whole.body.filing.id);
    expect(messages(x.body.errors)).toMatch(/2 employee\(s\) with ESI cover are at plants with no ESI employer code \(Bengaluru, Office\)/);
  });

  it("PT per registration inside a state", async () => {
    const state = await generate({ kind: "PT_RETURN", month: "2026-04", state: "MH" });
    expect(state.status).toBe(201);
    expect(state.body.filing).toMatchObject({ state: "MH", stateCode: "MH", establishment: null, rowCount: 2 });
    const r1 = await generate({ kind: "PT_RETURN", month: "2026-04", state: "mh", establishment: PT_R1 });
    expect(r1.status, JSON.stringify(r1.body)).toBe(201);
    expect(r1.body.filing).toMatchObject({ state: `MH#${PT_R1}`, stateCode: "MH", establishment: PT_R1, rowCount: 1, fileName: `PT_MH_${PT_R1}_2026-04.csv`, locationId: "pune" });
    expect(r1.body.superseded).toBe(state.body.filing.id);
    expect(messages(r1.body.errors)).toMatch(/at plants with no PT registration number \(Nashik\).*E2.*whole-state return/);
    // KA has no registrations: the whole-state return is unaffected.
    const ka = await generate({ kind: "PT_RETURN", month: "2026-04", state: "KA" });
    expect(ka.status).toBe(201);
    expect(ka.body.filing.state).toBe("KA");
  });

  it("plant-restricted HR works with an establishment only when every plant with that code is theirs", async () => {
    as("pune-hr", "HR");
    expect((await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_A })).body.error).toMatch(/every plant with PF establishment code/);
    expect((await generate({ kind: "PF_ECR", month: "2026-04" })).status).toBe(403);
    // Pune is the only plant with this PT registration.
    const pt = await generate({ kind: "PT_RETURN", month: "2026-04", state: "MH", establishment: PT_R1 });
    expect(pt.status).toBe(201);
    let mine = await list();
    expect(mine.body.establishments.PF_ECR.establishments).toEqual([]);
    expect(mine.body.establishments.PT_RETURN.establishments.map((e: { key: string }) => e.key)).toEqual([`MH#${PT_R1}`]);
    expect(mine.body.filings.map((f: { state: string }) => f.state)).toEqual([`MH#${PT_R1}`, `MH#${PT_R1}`]);

    as("a-hr", "HR");
    // The current whole-company ECR covers plants that are not theirs: they cannot replace it.
    const blocked = await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_A });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toMatch(/whole-company 2026-04 return is current/);
    as("hr", "HR");
    expect((await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_A })).status).toBe(201);
    as("a-hr", "HR");
    const a = await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_A });
    expect(a.status, JSON.stringify(a.body)).toBe(201);
    expect((await download(a.body.filing.id)).status).toBe(200);
    expect((await generate({ kind: "PF_ECR", month: "2026-04", establishment: PF_B })).status).toBe(403);
    mine = await list("?kind=PF_ECR");
    expect(mine.body.filings.length).toBeGreaterThan(0);
    expect(mine.body.filings.every((f: { state: string }) => f.state === `#${PF_A}`)).toBe(true);
    expect(mine.body.establishments.PF_ECR.establishments.map((e: { code: string }) => e.code)).toEqual([PF_A]);
    expect(mine.body.establishments.PF_ECR.unassigned).toEqual([]);
    const b = await shared.db.statutoryFiling.findFirstOrThrow({ where: { kind: "PF_ECR", state: `#${PF_B}` } });
    expect((await download(b.id)).status).toBe(404);
    expect((await act(b.id, { action: "file" })).status).toBe(404);
  });

  it("a company whose plants share one code generates the whole-company file exactly as before", async () => {
    shared.companyId = "one"; as("one-hr", "HR");
    const whole = await generate({ kind: "PF_ECR", month: "2026-04" });
    expect(whole.status).toBe(201);
    expect(whole.body.filing).toMatchObject({ state: null, rowCount: 2, fileName: "ECR_2026-04.txt" });
    expect(whole.body.filing.totalsJson.establishment).toBeUndefined();
    expect(messages(whole.body.errors)).not.toMatch(/establishment/);
    const listed = await list();
    expect(listed.body.establishments.PF_ECR).toMatchObject({ establishments: [{ code: "GJAHD0000009", plants: ["Plant 1", "Plant 2"] }], unassigned: [] });
    // The establishment file for that one code has the same rows.
    const one = await generate({ kind: "PF_ECR", month: "2026-04", establishment: "GJAHD0000009" });
    expect(one.status).toBe(201);
    expect(one.body.filing.fileSha256).toBe(whole.body.filing.fileSha256);
    const [a, b] = await Promise.all([whole.body.filing.id, one.body.filing.id].map(async (id) => (await shared.db.statutoryFiling.findUniqueOrThrow({ where: { id } })).content));
    expect(b).toBe(a);
    // Other companies' establishments are not listed.
    expect(listed.body.establishments.PF_ECR.establishments).toHaveLength(1);
  });

  it("files an employee under the plant on the payslip, falling back to the current plant for older payslips", async () => {
    const db = shared.db;
    const run = await db.payrollRun.create({ data: { companyId: "c", month: "2026-05", status: "LOCKED", processedById: "hr", approvedById: "admin", approvedAt: new Date("2026-06-02"),
      totalsJson: { settingsSnapshot: { payrollRules: { workingDaysPerMonth: 26, pfEmployeeRate: 12, pfWageCeiling: 15000, esiEmployeeRate: 0.75, esiGrossCeiling: 21000, ptAnnualSlabs: [{ from: 0, to: 10000, monthly: 0 }, { from: 10000, to: 999999, monthly: 200 }] } } } } });
    const slip = (employeeId: string, locationId: string | null) => db.payslip.create({ data: {
      payrollRunId: run.id, employeeId, locationId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20000, totalDeductions: 1400, netPay: 18600,
      componentsJson: { lines: [{ code: "BASIC", type: "EARNING", amount: 10000 }, { code: "PF", type: "DEDUCTION", amount: 1200 }, { code: "PT", type: "DEDUCTION", amount: 200 }], inputs: { basic: 10000, components: [] } } as never,
    } });
    // E1 was paid at Pune for May and moved to Nashik afterwards; E2's payslip predates plant stamping.
    await slip("e1", "pune");
    await slip("e2", null);
    await db.employee.update({ where: { id: "e1" }, data: { locationId: "nashik" } });
    try {
      const a = await generate({ kind: "PF_ECR", month: "2026-05", establishment: PF_A });
      expect(a.status, JSON.stringify(a.body)).toBe(201);
      expect(a.body.filing.rowCount).toBe(1);
      expect((await db.statutoryFiling.findUniqueOrThrow({ where: { id: a.body.filing.id } })).content).toMatch(/^100200300401#~#/);
      const b = await generate({ kind: "PF_ECR", month: "2026-05", establishment: PF_B });
      expect(b.status).toBe(201);
      expect(b.body.filing.rowCount).toBe(1);
      expect((await db.statutoryFiling.findUniqueOrThrow({ where: { id: b.body.filing.id } })).content).toMatch(/^100200300402#~#/);
      // The PT registration of the payslip's plant applies too.
      const pt = await generate({ kind: "PT_RETURN", month: "2026-05", state: "MH", establishment: PT_R1 });
      expect(pt.status).toBe(201);
      expect(pt.body.filing.rowCount).toBe(1);
      // With no plant on the payslip, E1 would now count as Nashik.
      await db.payslip.updateMany({ where: { payrollRunId: run.id, employeeId: "e1" }, data: { locationId: null } });
      const moved = await generate({ kind: "PF_ECR", month: "2026-05", establishment: PF_B });
      expect(moved.body.filing.rowCount).toBe(2);
      expect((await generate({ kind: "PF_ECR", month: "2026-05", establishment: PF_A })).status).toBe(422);
    } finally {
      await db.employee.update({ where: { id: "e1" }, data: { locationId: "pune" } });
    }
  });
});
