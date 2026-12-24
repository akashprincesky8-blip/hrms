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
 * Published OT rule hour limits in the payroll run: the stricter of the
 * company OT caps and the rule's per-day / per-quarter limits applies, the
 * quarterly limit counts overtime paid by an earlier month of the quarter,
 * and time over a limit is not paid as overtime but reported on the payslip
 * with the rule named. A second company without an OT rule pays the same
 * overtime in full (company caps only, as before).
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "payroll", companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: shared.companyId, employeeId: undefined, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { POST as runPayroll } from "../src/app/api/payroll/run/route";
import { DEFAULT_PAYROLL_RULES } from "../src/lib/rules";

const d = (day: string) => new Date(day.length === 10 ? `${day}T00:00:00.000Z` : day);
const send = (path: string, data: unknown) => new Request(`http://localhost${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data) });

type Line = { code: string; amount: number };
type Slip = { lines: Line[]; warnings?: string[]; otMinutes?: number; inputs: { buckets: { minutes: number; multiplier: number }[]; otRule?: unknown; otStatutoryExcess?: Record<string, unknown> } };
const amount = (slip: Slip, code: string) => slip.lines.find((l) => l.code === code)?.amount;
const hourly = 20_000 / DEFAULT_PAYROLL_RULES.workingDaysPerMonth / DEFAULT_PAYROLL_RULES.hoursPerDay;

describe("published OT hour limits in payroll", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;
  const slips = new Map<string, Slip>();
  let runWarnings: string[] = [];

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-ot-limits-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    const db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    shared.db = db;

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "No rule company", code: "C2" }] });
    const person = (id: string, companyId = "c") => ({ id, companyId, employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: d("2020-01-01"), baseSalary: 20_000 });
    // A: overtime paid in July (same quarter); B: within the limits; N: company without an OT rule.
    await db.employee.createMany({ data: [person("a"), person("b"), person("n", "c2")] });

    // July 2025: calculated and approved; A was paid 120 minutes of overtime
    // (written as payroll writes them, under the payroll period guard).
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT set_config('hrms.payroll_write', 'on', true)`;
      await tx.attendanceRecord.create({ data: { companyId: "c", employeeId: "a", date: d("2025-07-15"), status: "PRESENT", workedMinutes: 600, checkInAt: d("2025-07-15T03:30:00Z"), checkOutAt: d("2025-07-15T13:30:00Z") } });
      await tx.overtimeLog.create({ data: { id: "ot-a-july", companyId: "c", employeeId: "a", date: d("2025-07-15"), status: "APPROVED", actualMinutes: 120, multiplier: 2, otType: "WEEKDAY" } });
      for (const companyId of ["c", "c2"]) {
        await tx.payrollRun.create({ data: { id: `july-${companyId}`, companyId, month: "2025-07", status: "LOCKED", processedById: "p", approvedById: "q", approvedAt: d("2025-08-01") } });
      }
      await tx.payslip.create({ data: { id: "july-a", payrollRunId: "july-c", employeeId: "a", workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 20_000, totalDeductions: 0, netPay: 20_000, componentsJson: { lines: [] } } });
      await tx.overtimeLog.update({ where: { id: "ot-a-july" }, data: { payableMinutes: 120, payslipId: "july-a" } });
    });

    // August: present every day; 600 minutes worked on the overtime days.
    const otDays: Record<string, string[]> = { a: ["05", "12", "19"], b: ["05"], n: ["05", "12", "19"] };
    const rows = [];
    for (const [employeeId, companyId] of [["a", "c"], ["b", "c"], ["n", "c2"]] as const) {
      for (let day = 1; day <= 31; day++) {
        const dd = String(day).padStart(2, "0");
        const date = `2025-08-${dd}`;
        const worked = otDays[employeeId].includes(dd) ? 600 : 480;
        rows.push({ companyId, employeeId, date: d(date), status: "PRESENT" as const, workedMinutes: worked, checkInAt: d(`${date}T03:30:00Z`), checkOutAt: new Date(d(`${date}T03:30:00Z`).getTime() + worked * 60_000) });
      }
    }
    await db.attendanceRecord.createMany({ data: rows });
    const ot = (id: string, employeeId: string, companyId: string, day: string, minutes: number) => ({ id, companyId, employeeId, date: d(`2025-08-${day}`), status: "APPROVED" as const, actualMinutes: minutes, multiplier: 2, otType: "WEEKDAY" as const });
    await db.overtimeLog.createMany({ data: [
      ot("ot-a1", "a", "c", "05", 120), ot("ot-a2", "a", "c", "12", 60), ot("ot-a3", "a", "c", "19", 60),
      ot("ot-b1", "b", "c", "05", 60),
      ot("ot-n1", "n", "c2", "05", 120), ot("ot-n2", "n", "c2", "12", 60), ot("ot-n3", "n", "c2", "19", 60),
    ] });
    // Published OT rule (test values, not legal limits): 1 h a day, 3 h a quarter.
    await db.statutoryRule.create({ data: { id: "r-ot", companyId: "c", kind: "OT", state: null, effectiveFrom: d("2025-01-01"), payloadJson: { rateMultiplier: 2, maxHoursPerDay: 1, maxHoursPerWeek: null, maxHoursPerQuarter: 3 }, sourceRef: "Test notification 1/2025", status: "PUBLISHED", version: 1, createdById: "u" } });

    for (const companyId of ["c", "c2"]) {
      shared.companyId = companyId;
      const response = await runPayroll(send("/api/payroll/run", { month: "2025-08" }), undefined);
      expect(response.status, await response.clone().text()).toBe(200);
      const run = (await response.json()).run as { id: string; totalsJson: { warnings?: string[] } };
      runWarnings = [...runWarnings, ...(run.totalsJson.warnings ?? [])];
      for (const slip of await db.payslip.findMany({ where: { payrollRunId: run.id } })) slips.set(slip.employeeId, slip.componentsJson as unknown as Slip);
    }
  }, 240_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("pays only what the daily and quarterly limits allow and warns with the rule named", async () => {
    const a = slips.get("a")!;
    // 5 Aug: 60 of 120 (daily limit); 12 and 19 Aug: nothing, 120 + 60 = 180 used this quarter.
    expect(a.inputs.buckets).toEqual([{ minutes: 60, multiplier: 2 }]);
    expect(amount(a, "OT_PAY")).toBe(Math.round(hourly * 2 * 100) / 100);
    const warning = "Overtime of 3.00 h not paid as overtime: 1.00 h over the limit of 1 h a day; 2.00 h over the limit of 3 h a quarter under the published OT rule rule:r-ot v1. Review the approved overtime.";
    expect(a.warnings).toContain(warning);
    expect(runWarnings).toContain(`A: ${warning}`);
    expect(a.inputs.otStatutoryExcess).toMatchObject({ DAY: 60, QUARTER: 120, rule: { source: "rule:r-ot v1", maxHoursPerDay: 1, maxHoursPerQuarter: 3 } });
    expect(a.inputs.otRule).toEqual({ rateMultiplier: 2, source: "rule:r-ot v1" });
    const logs = await shared.db.overtimeLog.findMany({ where: { employeeId: "a", date: { gte: d("2025-08-01") } }, orderBy: { date: "asc" } });
    expect(logs.map((log) => log.payableMinutes)).toEqual([60, null, null]);
  });

  it("pays overtime within the limits in full, without a warning", () => {
    const b = slips.get("b")!;
    expect(b.inputs.buckets).toEqual([{ minutes: 60, multiplier: 2 }]);
    expect((b.warnings ?? []).filter((w) => /overtime/i.test(w))).toEqual([]);
    expect(b.inputs.otStatutoryExcess).toBeUndefined();
  });

  it("keeps the company caps alone without a published OT rule", () => {
    const n = slips.get("n")!;
    expect(n.inputs.buckets.reduce((sum, b) => sum + b.minutes, 0)).toBe(240);
    expect(amount(n, "OT_PAY")).toBeCloseTo(hourly * 4 * 2, 2);
    expect(n.inputs.otRule).toBeUndefined();
    expect((n.warnings ?? []).filter((w) => /overtime/i.test(w))).toEqual([]);
  });
});
