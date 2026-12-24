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
 * Control tower "returns" tile under a plant filter (or a plant-limited
 * viewer) for a company that files PF per establishment: only the
 * establishments of the plants in view are listed; an establishment shared
 * with a plant outside the view, or a whole-company return, stays
 * whole-company only. Real embedded PostgreSQL.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "ADMIN", sub: "u-admin", employeeId: "e-admin" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET } from "../src/app/api/control-tower/route";
import { dateOnlyInTimeZone } from "../src/lib/utils";
import { establishmentsInView, shiftMonth } from "../src/lib/control-tower";

interface TileJson { key: string; value: number | string | null; unit?: string; tone: string; state?: string; breakdown?: { label: string; value: number | string; tone?: string }[] }
interface SectionJson { key: string; tiles: TileJson[]; notes?: string[] }

const as = (sub: string, role: string, employeeId: string) => { shared.sub = sub; shared.role = role; shared.employeeId = employeeId; };
async function payroll(plantId?: string): Promise<SectionJson> {
  const res = await GET(new Request(`http://localhost/api/control-tower?section=payroll${plantId ? `&plantId=${plantId}` : ""}`), undefined);
  expect(res.status).toBe(200);
  return (await res.json()).section;
}
const returnsTile = (s: SectionJson) => {
  const t = s.tiles.find((x) => x.key === "returns");
  if (!t) throw new Error(`no returns tile: ${s.tiles.map((x) => x.key).join(", ")}`);
  return t;
};
const rows = (t: TileJson) => Object.fromEntries((t.breakdown ?? []).map((b) => [b.label, b.value]));

const PF_A = "MHPUN0000001";
const PF_B = "MHNSK0000002";
const PF_S = "MHSHR0000003";

describe("control tower returns under a plant filter", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let last: string;
  let runId: string;

  const filing = (state: string | null, status: "GENERATED" | "FILED" | "PAID") =>
    db.statutoryFiling.create({ data: { companyId: "c", kind: "PF_ECR", period: last, state, fileName: "f.txt", content: "x", fileSha256: "x", rowCount: 1, totalsJson: {}, status, generatedById: "u-admin", payrollRunId: runId } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-tower-plant-test-"));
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

    last = shiftMonth(dateOnlyInTimeZone(new Date(), "Asia/Kolkata").toISOString().slice(0, 7), -1);
    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.location.createMany({ data: [
      { id: "pune", companyId: "c", name: "Pune", state: "MH", pfEstablishmentCode: PF_A },
      { id: "nashik", companyId: "c", name: "Nashik", state: "MH", pfEstablishmentCode: PF_B },
      // Two plants under one PF code.
      { id: "s1", companyId: "c", name: "Shared one", state: "MH", pfEstablishmentCode: PF_S },
      { id: "s2", companyId: "c", name: "Shared two", state: "MH", pfEstablishmentCode: PF_S },
    ] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr1", "HR")] });
    await db.userPlantAccess.create({ data: { userId: "u-hr1", locationId: "pune" } });
    const employee = (id: string, locationId: string, userId: string | null = null) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), locationId, userId });
    await db.employee.createMany({ data: [
      employee("e-admin", "pune", "u-admin"), employee("e-hr1", "pune", "u-hr1"),
      employee("e1", "pune"), employee("e2", "nashik"), employee("e3", "s1"), employee("e4", "s2"),
    ] });
    const run = await db.payrollRun.create({ data: { companyId: "c", month: last, status: "LOCKED", approvedAt: new Date() } });
    runId = run.id;
    const lines = [{ code: "BASIC", type: "EARNING", amount: 10000 }, { code: "PF", type: "DEDUCTION", amount: 1200 }];
    const slip = (employeeId: string, locationId: string) => ({ payrollRunId: run.id, employeeId, locationId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20000, totalDeductions: 1200, netPay: 18800, componentsJson: { lines } });
    await db.payslip.createMany({ data: [slip("e1", "pune"), slip("e2", "nashik"), slip("e3", "s1"), slip("e4", "s2")] });
    await db.statutoryRule.create({ data: { companyId: "c", kind: "PF", effectiveFrom: new Date("2020-01-01"), payloadJson: {}, sourceRef: "EPF", status: "PUBLISHED", createdById: "u-admin" } });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("works out which establishments are wholly in view", () => {
    const locations = [
      { id: "a", pfEstablishmentCode: "pf 1", esiEmployerCode: "E1" },
      { id: "b", pfEstablishmentCode: "PF1", esiEmployerCode: "E2" },
      { id: "c", pfEstablishmentCode: "PF2", esiEmployerCode: null },
    ];
    expect([...establishmentsInView(locations, "PF_ECR", ["a"])]).toEqual([]);
    expect([...establishmentsInView(locations, "PF_ECR", ["a", "b"])]).toEqual(["PF1"]);
    expect([...establishmentsInView(locations, "ESI_RETURN", ["a"])]).toEqual(["E1"]);
  });

  it("before any establishment return a filtered view stays whole-company only", async () => {
    as("u-admin", "ADMIN", "e-admin");
    expect(returnsTile(await payroll("pune")).state).toBe("company_only");
  });

  it("a plant filter lists only that plant's establishment", async () => {
    as("u-admin", "ADMIN", "e-admin");
    await filing(`#${PF_A}`, "FILED");
    const all = returnsTile(await payroll());
    expect(rows(all)).toEqual({ [`PF ECR: ${PF_A}`]: "Filed, challan not recorded", [`PF ECR: ${PF_B}`]: "Not generated", [`PF ECR: ${PF_S}`]: "Not generated" });

    const pune = returnsTile(await payroll("pune"));
    expect(rows(pune)).toEqual({ [`PF ECR: ${PF_A}`]: "Filed, challan not recorded" });
    expect(pune).toMatchObject({ value: 0, unit: "of 1" });

    const nashik = await payroll("nashik");
    expect(rows(returnsTile(nashik))).toEqual({ [`PF ECR: ${PF_B}`]: "Not generated" });
    expect(returnsTile(nashik)).toMatchObject({ value: 1, unit: "of 1" });
    expect(nashik.tiles.find((x) => x.key === "challans")).toMatchObject({ value: 0, unit: "of 1" });

    // PF_S also covers plant s2, outside the filter.
    const s1 = await payroll("s1");
    expect(returnsTile(s1).state).toBe("company_only");
    expect(s1.notes?.join("\n")).toMatch(/shown only for the whole company/);
  });

  it("a plant-limited viewer sees their plant's establishment", async () => {
    as("u-hr1", "HR", "e-hr1");
    expect(rows(returnsTile(await payroll()))).toEqual({ [`PF ECR: ${PF_A}`]: "Filed, challan not recorded" });
  });

  it("a whole-company return is shown only for the whole company", async () => {
    as("u-admin", "ADMIN", "e-admin");
    await db.statutoryFiling.updateMany({ where: { kind: "PF_ECR" }, data: { status: "SUPERSEDED" } });
    await filing(null, "PAID");
    expect(returnsTile(await payroll("pune")).state).toBe("company_only");
    expect(rows(returnsTile(await payroll()))).toEqual({ "PF ECR": "Challan recorded" });
  });
});
