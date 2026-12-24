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
 * Control tower "returns" tile for a company that files PF and PT per
 * establishment: every establishment on the month's payroll (by the plant on
 * the payslip, else the employee's current plant) is an item, and one without
 * a return counts as not generated. Real embedded PostgreSQL.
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
import { shiftMonth } from "../src/lib/control-tower";

interface TileJson { key: string; value: number | string | null; unit?: string; tone: string; state?: string; breakdown?: { label: string; value: number | string; tone?: string }[] }
interface SectionJson { key: string; tiles: TileJson[]; notes?: string[] }

const as = (sub: string, role: string, employeeId: string) => { shared.sub = sub; shared.role = role; shared.employeeId = employeeId; };
async function payroll(): Promise<SectionJson> {
  const res = await GET(new Request("http://localhost/api/control-tower?section=payroll"), undefined);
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
const PF_C = "MHOLD0000003";
const PF_D = "MHSAT0000004";
const PT_R1 = "27000000001P";

describe("control tower returns per establishment", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;
  let last: string;
  let runId: string;

  const filing = (kind: "PF_ECR" | "PT_RETURN", state: string | null, status: "GENERATED" | "FILED" | "PAID" | "SUPERSEDED") =>
    db.statutoryFiling.create({ data: { companyId: "c", kind, period: last, state, fileName: "f.txt", content: "x", fileSha256: "x", rowCount: 1, totalsJson: {}, status, generatedById: "u-admin", payrollRunId: runId } });

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-tower-est-test-"));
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
      { id: "pune", companyId: "c", name: "Pune", state: "MH", pfEstablishmentCode: PF_A, ptRegistrationNo: PT_R1 },
      { id: "nashik", companyId: "c", name: "Nashik", state: "MH", pfEstablishmentCode: PF_B },
      { id: "old", companyId: "c", name: "Old plant", state: "MH", pfEstablishmentCode: PF_C },
      { id: "satara", companyId: "c", name: "Satara", state: "MH", pfEstablishmentCode: PF_D },
      { id: "office", companyId: "c", name: "Office", state: "MH" },
    ] });
    const user = (id: string, role: string) => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId: "c", mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr1", "HR")] });
    await db.userPlantAccess.create({ data: { userId: "u-hr1", locationId: "pune" } });
    const employee = (id: string, locationId: string, userId: string | null = null) => ({ id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2019-01-01"), locationId, userId });
    await db.employee.createMany({ data: [
      employee("e-admin", "pune", "u-admin"), employee("e-hr1", "pune", "u-hr1"),
      employee("e1", "pune"), employee("e2", "nashik"), employee("e3", "office"),
      // Paid at the old plant last month, transferred to Nashik since.
      employee("e4", "nashik"),
      // Payslip from before Stage 6 (no plant on it): filed by the current plant, Satara.
      employee("e5", "satara"),
    ] });
    const run = await db.payrollRun.create({ data: { companyId: "c", month: last, status: "LOCKED", approvedAt: new Date() } });
    runId = run.id;
    const lines = [{ code: "BASIC", type: "EARNING", amount: 10000 }, { code: "PF", type: "DEDUCTION", amount: 1200 }, { code: "PT", type: "DEDUCTION", amount: 200 }];
    const slip = (employeeId: string, locationId: string | null) => ({ payrollRunId: run.id, employeeId, locationId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20000, totalDeductions: 1400, netPay: 18600, componentsJson: { lines } });
    await db.payslip.createMany({ data: [slip("e1", "pune"), slip("e2", "nashik"), slip("e3", "office"), slip("e4", "old"), slip("e5", null)] });
    await db.statutoryRule.createMany({ data: [
      { companyId: "c", kind: "PF", effectiveFrom: new Date("2020-01-01"), payloadJson: {}, sourceRef: "EPF", status: "PUBLISHED", createdById: "u-admin" },
      { companyId: "c", kind: "PT", state: "MH", effectiveFrom: new Date("2020-01-01"), payloadJson: {}, sourceRef: "MH PT", status: "PUBLISHED", createdById: "u-admin" },
    ] });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("without any return keeps one whole-company PF item and one state PT item", async () => {
    as("u-admin", "ADMIN", "e-admin");
    const t = returnsTile(await payroll());
    expect(t).toMatchObject({ value: 2, unit: "of 2" });
    expect(rows(t)).toEqual({ "PF ECR": "Not generated", "PT return (MH)": "Not generated" });
  });

  it("filing per establishment lists every establishment on the payroll; missing ones are not generated", async () => {
    as("u-admin", "ADMIN", "e-admin");
    await filing("PF_ECR", `#${PF_A}`, "PAID");
    await filing("PT_RETURN", `MH#${PT_R1}`, "GENERATED");
    const s = await payroll();
    const t = returnsTile(s);
    // PF: A paid; B, C (the old plant on e4's payslip) and D (e5's current plant, no plant on the payslip) have no return. PT: R1 generated.
    expect(rows(t)).toEqual({
      [`PF ECR: ${PF_A}`]: "Challan recorded",
      [`PF ECR: ${PF_B}`]: "Not generated",
      [`PF ECR: ${PF_C}`]: "Not generated",
      [`PF ECR: ${PF_D}`]: "Not generated",
      [`PT return (MH): ${PT_R1}`]: "Generated, not filed",
    });
    expect(t).toMatchObject({ value: 4, unit: "of 5" });
    expect(["watch", "action"]).toContain(t.tone);
    expect(t.breakdown!.find((b) => b.label === `PF ECR: ${PF_A}`)!.tone).toBe("ok");
    expect(s.tiles.find((x) => x.key === "challans")).toMatchObject({ value: 1, unit: "of 5" });
    // Employees at plants without a code are in no establishment's return.
    expect(s.notes?.join("\n")).toMatch(/PF ECR: 1 employee\(s\) .* no PF establishment code/);
    expect(s.notes?.join("\n")).toMatch(/PT return \(MH\): 4 employee\(s\) .* no PT registration number/);
  });

  it("once every establishment is filed the tile is ok; a whole-company return goes back to one item", async () => {
    as("u-admin", "ADMIN", "e-admin");
    for (const code of [PF_B, PF_C, PF_D]) await filing("PF_ECR", `#${code}`, "FILED");
    await db.statutoryFiling.updateMany({ where: { kind: "PT_RETURN" }, data: { status: "PAID" } });
    let t = returnsTile(await payroll());
    expect(t).toMatchObject({ value: 0, unit: "of 5", tone: "ok" });

    await db.statutoryFiling.updateMany({ where: { kind: "PF_ECR" }, data: { status: "SUPERSEDED" } });
    await filing("PF_ECR", null, "PAID");
    t = returnsTile(await payroll());
    expect(rows(t)).toEqual({ "PF ECR": "Challan recorded", [`PT return (MH): ${PT_R1}`]: "Challan recorded" });
    expect(t).toMatchObject({ value: 0, unit: "of 2", tone: "ok" });
  });

  it("a plant-restricted viewer still sees no company-wide or partly covered returns", async () => {
    as("u-hr1", "HR", "e-hr1");
    const t = returnsTile(await payroll());
    expect(t.state).toBe("company_only");
  });
});
