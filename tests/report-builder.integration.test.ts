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
 * Report builder against the real migrations: row scoping (team, plant),
 * pay fields refused without permission, shared reports running with the
 * runner's permissions, scheduled snapshots per recipient (idempotent),
 * snapshot download limited to its recipient, truncation at the row cap, and
 * every dataset's whitelisted columns and filters being valid Prisma.
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "HR", sub: "u-hr", employeeId: "e-hr" as string | undefined, companyId: "c" }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: shared.sub, email: `${shared.sub}@example.test`, role: shared.role, companyId: shared.companyId, employeeId: shared.employeeId, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { DATASETS, DATASET_KEYS, ROW_CAP, type DatasetKey } from "../src/lib/report-builder";
import { runScheduledReports, SNAPSHOT_TTL_DAYS } from "../src/lib/jobs/scheduled-reports";
import { getJob } from "../src/lib/scheduler";
import { parseDateOnly, todayISO } from "../src/lib/utils";
import { GET as builderMeta, POST as builderRun } from "../src/app/api/reports/builder/route";
import { GET as listSaved, POST as createSaved } from "../src/app/api/reports/saved/route";
import { DELETE as deleteSaved, GET as getSaved, PATCH as patchSaved, POST as runSaved } from "../src/app/api/reports/saved/[id]/route";
import { GET as listSnapshots } from "../src/app/api/reports/saved/[id]/snapshots/route";
import { GET as downloadSnapshot } from "../src/app/api/reports/saved/[id]/snapshots/[snapshotId]/route";
import { GET as legacyReports } from "../src/app/api/reports/route";

type Who = { sub: string; role: string; employeeId?: string; companyId?: string };
const ADMIN: Who = { sub: "u-admin", role: "ADMIN" };
const HR: Who = { sub: "u-hr", role: "HR", employeeId: "e-hr" };
const HR_B: Who = { sub: "u-hrb", role: "HR" }; // limited to plant B
const MGR: Who = { sub: "u-mgr", role: "MANAGER", employeeId: "e-mgr" };
const EMP: Who = { sub: "u-emp", role: "EMPLOYEE", employeeId: "e-r1" };
const BIG: Who = { sub: "u-big", role: "ADMIN", companyId: "c3" };
const actAs = (who: Who) => { shared.sub = who.sub; shared.role = who.role; shared.employeeId = who.employeeId; shared.companyId = who.companyId ?? "c"; };
const req = (method: string, path: string, body?: unknown) => new Request(`http://localhost${path}`, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
type Json = { status: number; body: Record<string, unknown> & { error?: string } };
const json = async (response: Response): Promise<Json> => ({ status: response.status, body: await response.json() });
type Rows = { rows: Record<string, unknown>[]; columns: { key: string; label: string }[]; truncated: boolean; rowCount: number };

describe("report builder (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  const run = async (who: Who, config: unknown, extra: Record<string, unknown> = {}) => { actAs(who); return json(await builderRun(req("POST", "/api/reports/builder", { config, ...extra }), undefined)); };
  const rowsOf = (r: Json) => (r.body as unknown as Rows).rows;
  const codes = (r: Json) => rowsOf(r).map((row) => row.employeeCode).sort();
  const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
  const save = async (who: Who, body: unknown) => { actAs(who); return json(await createSaved(req("POST", "/api/reports/saved", body), undefined)); };
  const runReport = async (who: Who, id: string) => { actAs(who); return json(await runSaved(req("POST", `/api/reports/saved/${id}`, {}), ctx(id))); };
  const download = async (who: Who, id: string, snapshotId: string) => { actAs(who); return downloadSnapshot(req("GET", `/api/reports/saved/${id}/snapshots/${snapshotId}`), { params: Promise.resolve({ id, snapshotId }) }); };

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-reportbuilder-"));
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

    await db.company.createMany({ data: [{ id: "c", name: "Company", code: "C" }, { id: "c2", name: "Other", code: "C2" }, { id: "c3", name: "Big", code: "C3" }] });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: { workingDaysPerMonth: 26 } } });
    await db.location.createMany({ data: [{ id: "plant-a", companyId: "c", name: "Plant A" }, { id: "plant-b", companyId: "c", name: "Plant B" }] });
    await db.department.create({ data: { id: "d-ops", companyId: "c", name: "Ops", code: "OPS" } });
    const user = (id: string, role: string, companyId = "c") => ({ id, email: `${id}@example.test`, passwordHash: "x", role: role as never, companyId, isActive: true, mustChangePassword: false });
    await db.user.createMany({ data: [user("u-admin", "ADMIN"), user("u-hr", "HR"), user("u-hrb", "HR"), user("u-mgr", "MANAGER"), user("u-emp", "EMPLOYEE"), user("u-off", "HR"), user("u-x", "HR", "c2"), user("u-big", "ADMIN", "c3")] });
    await db.user.update({ where: { id: "u-off" }, data: { isActive: false } });
    await db.userPlantAccess.create({ data: { userId: "u-hrb", locationId: "plant-b" } });
    const person = (id: string, userId: string | null, extra: Record<string, unknown> = {}) => ({
      id, companyId: "c", employeeCode: id.toUpperCase(), firstName: id, lastName: "Person", email: `${id}@example.test`, dateOfJoining: new Date("2020-01-01"),
      userId, locationId: "plant-a", departmentId: "d-ops", baseSalary: 30000, bankAccount: `AC-${id}`, panNumber: "ABCDE1234F", ...extra,
    });
    await db.employee.createMany({ data: [
      person("e-hr", "u-hr"),
      person("e-mgr", "u-mgr"),
      person("e-r1", "u-emp", { managerId: "e-mgr" }),
      person("e-r2", null, { managerId: "e-mgr", locationId: "plant-b" }),
      person("e-other", null, { firstName: "=HYPERLINK(1)" }),
      person("e-b", null, { locationId: "plant-b", baseSalary: 45000 }),
    ] });
    // Managers may build reports in this company (default: ADMIN/HR only).
    await db.rolePermission.create({ data: { companyId: "c", role: "MANAGER", permission: "reports.build", scope: "COMPANY" } });

    // One row of everything, for team r1 and other.
    const day = (n: number) => new Date(Date.UTC(2026, 10, n));
    await db.attendanceRecord.createMany({ data: ["e-mgr", "e-r1", "e-r2", "e-other", "e-b"].flatMap((employeeId) => [1, 2, 3].map((n) => ({ companyId: "c", employeeId, date: day(n), status: "PRESENT" as const, workedMinutes: 480, lateMinutes: n === 2 ? 15 : 0, checkInAt: new Date(Date.UTC(2026, 10, n, 3, 30)) }))) });
    await db.leaveType.create({ data: { id: "lt-cl", companyId: "c", name: "Casual Leave", code: "CL" } });
    await db.leaveRequest.createMany({ data: ["e-r1", "e-other"].map((employeeId) => ({ employeeId, leaveTypeId: "lt-cl", startDate: day(10), endDate: day(11), days: 2, reason: "Family" })) });
    await db.overtimeLog.createMany({ data: ["e-r1", "e-other"].map((employeeId) => ({ companyId: "c", employeeId, date: day(4), actualMinutes: 90 })) });
    await db.payrollRun.create({ data: { id: "run-1", companyId: "c", month: "2026-06", status: "LOCKED" } });
    await db.payslip.createMany({ data: ["e-mgr", "e-r1", "e-other"].map((employeeId) => ({ payrollRunId: "run-1", employeeId, workedDays: 26, paidDays: 26, lopDays: 0, grossEarnings: 30000, totalDeductions: 2000, netPay: 28000, componentsJson: {} })) });
    await db.separation.create({ data: { companyId: "c", employeeId: "e-other", type: "RESIGNATION", reason: "Moving", requestedOn: day(5), createdById: "u-hr" } });
    await db.jobOpening.create({ data: { id: "op-1", companyId: "c", title: "Fitter", locationId: "plant-a" } });
    await db.jobApplication.create({ data: { openingId: "op-1", companyId: "c", candidateName: "Ravi", email: "ravi@example.test", currentCtc: 300000, expectedCtc: 360000 } });
    await db.trainingProgram.create({ data: { id: "tp-1", companyId: "c", title: "Fire safety" } });
    await db.trainingCertificate.create({ data: { companyId: "c", employeeId: "e-r1", programId: "tp-1", certifiedOn: day(1), expiresOn: new Date(Date.UTC(2026, 0, 1)), issuedById: "u-hr" } });
    await db.asset.create({ data: { id: "as-1", companyId: "c", name: "Laptop", category: "IT", locationId: "plant-a", purchaseCost: 50000 } });
    await db.assetAssignment.create({ data: { assetId: "as-1", employeeId: "e-r1" } });
    await db.visitor.create({ data: { id: "v-1", companyId: "c", name: "Vendor Rep", phone: "9000000000" } });
    await db.visitorPass.createMany({ data: [
      { companyId: "c", locationId: "plant-a", visitorId: "v-1", hostEmployeeId: "e-mgr", passNo: "VP-1", purpose: "Meeting", expectedAt: day(6), validTo: day(7), createdById: "u-hr" },
      { companyId: "c", locationId: "plant-b", visitorId: "v-1", hostEmployeeId: "e-b", passNo: "VP-2", purpose: "Audit", expectedAt: day(6), validTo: day(7), createdById: "u-hr" },
    ] });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("lists only the datasets and columns the user may see", async () => {
    actAs(HR);
    const hr = await json(await builderMeta(req("GET", "/api/reports/builder"), undefined));
    expect(hr.status).toBe(200);
    const hrSets = hr.body.datasets as { key: string; columns: { key: string }[]; filters: { key: string }[] }[];
    expect(hrSets.map((d) => d.key)).toEqual([...DATASET_KEYS]);
    expect(hrSets.find((d) => d.key === "employees")!.columns.map((c) => c.key)).toContain("bankAccount");

    actAs(MGR);
    const mgr = await json(await builderMeta(req("GET", "/api/reports/builder"), undefined));
    const mgrSets = mgr.body.datasets as typeof hrSets;
    expect(mgrSets.map((d) => d.key)).not.toContain("visitors");
    const employees = mgrSets.find((d) => d.key === "employees")!;
    expect(employees.columns.map((c) => c.key)).not.toContain("bankAccount");
    expect(employees.columns.map((c) => c.key)).not.toContain("baseSalary");
    expect(employees.filters.map((f) => f.key)).not.toContain("baseSalary");
    expect(mgrSets.find((d) => d.key === "payslips")!.columns.map((c) => c.key)).not.toContain("netPay");

    actAs(EMP);
    expect((await builderMeta(req("GET", "/api/reports/builder"), undefined)).status).toBe(403);
  });

  it("gives a manager only their team, a plant-limited HR only their plant", async () => {
    const config = { dataset: "employees", columns: ["employeeCode", "name", "plant"] };
    expect(codes(await run(MGR, config))).toEqual(["E-MGR", "E-R1", "E-R2"]);
    expect(codes(await run(HR, config))).toEqual(["E-B", "E-HR", "E-MGR", "E-OTHER", "E-R1", "E-R2"]);
    expect(codes(await run(HR_B, config))).toEqual(["E-B", "E-R2"]);
    // Attendance: managers hold attendance.view OWN by default, so only their own card.
    const att = await run(MGR, { dataset: "attendance", columns: ["employeeCode", "date", "checkIn", "lateMinutes"], period: { kind: "dates", from: "2026-11-01", to: "2026-11-30" } });
    expect(att.status).toBe(200);
    expect(new Set(rowsOf(att).map((r) => r.employeeCode))).toEqual(new Set(["E-MGR"]));
    expect(rowsOf(att)[0]).toMatchObject({ date: "2026-11-01", checkIn: "09:00" });
    // Leave: managers approve their team.
    expect(codes(await run(MGR, { dataset: "leave", columns: ["employeeCode", "days"] }))).toEqual(["E-R1"]);
    // Gate passes: the plant-B desk sees plant B only.
    const gate = await run(HR_B, { dataset: "visitors", columns: ["passNo", "plant", "host"] });
    expect(rowsOf(gate)).toEqual([{ passNo: "VP-2", plant: "Plant B", host: "e-b Person" }]);
    expect((await run(MGR, { dataset: "visitors", columns: ["passNo"] })).status).toBe(403);
    // Employees cannot use the builder at all.
    expect((await run(EMP, config)).status).toBe(403);
  });

  it("refuses pay, bank and statutory fields without pay permission", async () => {
    const asMgr = async (config: unknown) => run(MGR, config);
    const col = await asMgr({ dataset: "employees", columns: ["employeeCode", "bankAccount"] });
    expect(col.status).toBe(403);
    expect(col.body.error).toMatch(/Bank account/);
    expect((await asMgr({ dataset: "employees", columns: ["employeeCode"], filters: [{ field: "baseSalary", op: "gte", value: 40000 }] })).status).toBe(403);
    expect((await asMgr({ dataset: "employees", groupBy: { fields: ["plant"], aggregates: [{ fn: "sum", column: "baseSalary" }] } })).status).toBe(403);
    expect((await asMgr({ dataset: "payslips", columns: ["employeeCode", "netPay"], period: { kind: "month", month: "2026-06" } })).status).toBe(403);
    expect(await db.auditLog.count({ where: { action: "ACCESS_DENIED", entity: "Report", userId: "u-mgr" } })).toBeGreaterThanOrEqual(4);
    // Payslips without amounts: managers see their own (payroll.payslips.view OWN), locked runs only.
    expect(codes(await asMgr({ dataset: "payslips", columns: ["employeeCode", "paidDays"], period: { kind: "month", month: "2026-06" } }))).toEqual(["E-MGR"]);

    const hr = await run(HR, { dataset: "employees", columns: ["employeeCode", "baseSalary", "bankAccount"], filters: [{ field: "baseSalary", op: "gte", value: 40000 }] });
    expect(hr.status).toBe(200);
    expect(rowsOf(hr)).toEqual([{ employeeCode: "E-B", baseSalary: 45000, bankAccount: "AC-e-b" }]);
    const recruitment = await run(MGR, { dataset: "recruitment", columns: ["candidateName", "expectedCtc"] });
    expect(recruitment.status).toBe(403); // CTC needs recruitment.manage
  });

  it("rejects configs outside the whitelist", async () => {
    expect((await run(HR, { dataset: "employees", columns: ["passwordHash"] })).status).toBe(400);
    expect((await run(HR, { dataset: "employees", columns: ["name"], filters: [{ field: "user.passwordHash", op: "eq", value: "x" }] })).status).toBe(400);
    expect((await run(HR, { dataset: "attendance", columns: ["date"] })).body.error).toMatch(/required/);
    expect((await run(HR, { dataset: "attendance", columns: ["date"], period: { kind: "dates", from: "2026-01-01", to: "2026-06-30" } })).body.error).toMatch(/93 days/);
    expect((await run(HR, { dataset: "employees", columns: ["name"] }, { limit: 0 })).status).toBe(400);
  });

  it("runs every dataset with every column, filter and a grouping", async () => {
    const period = (key: DatasetKey) => {
      const p = DATASETS[key].period;
      if (!p) return {};
      return { period: p.kind === "month" ? { kind: "month", month: "2026-06" } : { kind: "dates", from: "2026-01-01", to: "2026-03-31" } };
    };
    const sample = (type: string, op: string, options?: readonly string[]) =>
      type === "boolean" ? true : type === "number" ? 1 : type === "date" ? (op === "between" ? ["2026-01-01", "2026-12-31"] : "2026-06-01")
        : type === "enum" ? (op === "in" ? [options![0]] : options![0]) : op === "in" ? ["x"] : "x";
    for (const key of DATASET_KEYS) {
      const ds = DATASETS[key];
      const all = await run(ADMIN, { dataset: key, columns: ds.columns.map((c) => c.key), ...period(key) });
      expect(all.status, `${key}: ${all.body.error}`).toBe(200);
      for (const f of ds.filters) {
        for (const op of ({ string: ["eq", "in", "contains"], enum: ["eq", "in"], number: ["eq", "gte", "lte"], date: ["eq", "gte", "lte", "between"], boolean: ["eq"] } as Record<string, string[]>)[f.type]) {
          const r = await run(ADMIN, { dataset: key, columns: [ds.columns[0].key], filters: [{ field: f.key, op, value: sample(f.type, op, f.options) }], ...period(key) });
          expect(r.status, `${key}.${f.key} ${op}: ${r.body.error}`).toBe(200);
        }
      }
      const groupField = ds.columns.find((c) => c.type !== "number" && c.type !== "money")!.key;
      const numeric = ds.columns.find((c) => c.type === "number" || c.type === "money");
      const grouped = await run(ADMIN, { dataset: key, groupBy: { fields: [groupField], aggregates: [{ fn: "count" }, ...(numeric ? [{ fn: "sum", column: numeric.key }, { fn: "avg", column: numeric.key }] : [])] }, sort: { column: "count", dir: "desc" }, ...period(key) });
      expect(grouped.status, `${key} grouped: ${grouped.body.error}`).toBe(200);
    }
    // Spot checks on values.
    const att = await run(HR, { dataset: "attendance", period: { kind: "dates", from: "2026-11-01", to: "2026-11-30" }, groupBy: { fields: ["plant"], aggregates: [{ fn: "count" }, { fn: "sum", column: "lateMinutes" }] }, sort: { column: "plant" } });
    expect(rowsOf(att)).toEqual([{ plant: "Plant A", count: 9, sum_lateMinutes: 45 }, { plant: "Plant B", count: 6, sum_lateMinutes: 30 }]);
    const cert = await run(HR, { dataset: "training", columns: ["employeeCode", "program", "expired", "current"] });
    expect(rowsOf(cert)).toEqual([{ employeeCode: "E-R1", program: "Fire safety", expired: true, current: true }]);
    const assets = await run(HR, { dataset: "assets", columns: ["employeeCode", "asset", "returned"], filters: [{ field: "returned", op: "eq", value: false }] });
    expect(rowsOf(assets)).toEqual([{ employeeCode: "E-R1", asset: "Laptop", returned: false }]);
    const apps = await run(HR, { dataset: "recruitment", columns: ["candidateName", "plant", "expectedCtc"] });
    expect(rowsOf(apps)).toEqual([{ candidateName: "Ravi", plant: "Plant A", expectedCtc: 360000 }]);
  });

  it("exports CSV with a BOM and neutralised formula cells, and flags truncation", async () => {
    actAs(HR);
    const res = await builderRun(req("POST", "/api/reports/builder?format=csv", { config: { dataset: "employees", columns: ["employeeCode", "firstName", "baseSalary"], filters: [{ field: "employeeCode", op: "eq", value: "e-other" }] } }), undefined);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/csv/);
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await res.arrayBuffer());
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text.slice(1).split("\r\n")).toEqual(['"Employee code","First name","Monthly gross"', '"E-OTHER","\'=HYPERLINK(1)",30000']);
    expect(await db.auditLog.count({ where: { action: "REPORT_EXPORTED", userId: "u-hr" } })).toBe(1);

    // Preview limit
    const limited = await run(HR, { dataset: "employees", columns: ["employeeCode"] }, { limit: 2 });
    expect(limited.body).toMatchObject({ rowCount: 2, truncated: true });

    // Row cap: a company with more employees than the cap.
    await db.employee.createMany({ data: Array.from({ length: ROW_CAP + 5 }, (_, i) => ({ companyId: "c3", employeeCode: `B${String(i).padStart(6, "0")}`, firstName: "B", lastName: String(i), email: `b${i}@example.test`, dateOfJoining: new Date("2020-01-01") })) });
    const big = await run(BIG, { dataset: "employees", columns: ["employeeCode"] });
    expect(big.status).toBe(200);
    expect(big.body).toMatchObject({ rowCount: ROW_CAP, truncated: true, cap: ROW_CAP });
    const counted = await run(BIG, { dataset: "employees", groupBy: { fields: ["status"], aggregates: [{ fn: "count" }] } });
    expect(counted.body).toMatchObject({ truncated: true, rows: [{ status: "ACTIVE", count: ROW_CAP }] });
    actAs(BIG);
    const csv = await builderRun(req("POST", "/api/reports/builder?format=csv", { config: { dataset: "employees", columns: ["employeeCode"] } }), undefined);
    expect(csv.headers.get("x-report-truncated")).toBe("1");
    expect((await csv.text()).split("\r\n")).toHaveLength(ROW_CAP + 1);
  }, 120_000);

  const ids: Record<string, string> = {};

  it("saves, shares and runs a report with the RUNNER's permissions", async () => {
    const created = await save(HR, { name: "Team list", config: { dataset: "employees", columns: ["employeeCode", "name"] }, sharedRoles: ["MANAGER"] });
    expect(created.status, created.body.error).toBe(201);
    ids.team = (created.body.report as { id: string }).id;
    const pay = await save(HR, { name: "Salary list", config: { dataset: "employees", columns: ["employeeCode", "baseSalary"] }, sharedRoles: ["MANAGER"] });
    ids.pay = (pay.body.report as { id: string }).id;
    expect((await save(HR, { name: "Team list", config: { dataset: "employees", columns: ["name"] } })).status).toBe(409);

    // The manager sees both shared reports but runs them as themself.
    actAs(MGR);
    const listed = await json(await listSaved(req("GET", "/api/reports/saved"), undefined));
    expect((listed.body.reports as { name: string; recipientIds?: unknown }[]).map((r) => r.name)).toEqual(["Salary list", "Team list"]);
    expect((listed.body.reports as { recipientIds?: unknown }[])[0].recipientIds).toBeUndefined();
    expect(codes(await runReport(MGR, ids.team))).toEqual(["E-MGR", "E-R1", "E-R2"]);
    expect((await runReport(MGR, ids.pay)).status).toBe(403);
    expect(codes(await runReport(HR, ids.team))).toHaveLength(6);
    expect((await runReport(HR_B, ids.team)).status).toBe(404); // not shared with HR, not the owner
    expect((await runReport(EMP, ids.team)).status).toBe(403); // no reports.view

    // Only the owner (or an administrator) changes it.
    actAs(MGR);
    expect((await patchSaved(req("PATCH", `/api/reports/saved/${ids.team}`, { name: "Mine now" }), ctx(ids.team))).status).toBe(403);
    expect((await deleteSaved(req("DELETE", `/api/reports/saved/${ids.team}`), ctx(ids.team))).status).toBe(403);
    // A manager cannot save a report with pay fields they cannot see.
    expect((await save(MGR, { name: "Sneaky", config: { dataset: "employees", columns: ["bankAccount"] } })).status).toBe(403);
    // Patching keeps fields that are left out.
    actAs(HR);
    const patched = await json(await patchSaved(req("PATCH", `/api/reports/saved/${ids.team}`, { name: "Team list v2" }), ctx(ids.team)));
    expect(patched.body.report).toMatchObject({ name: "Team list v2", sharedRoles: ["MANAGER"], frequency: "NONE" });
  });

  it("checks schedules and recipients", async () => {
    const base = { name: "Sched", config: { dataset: "employees", columns: ["employeeCode"] } };
    expect((await save(HR, { ...base, frequency: "WEEKLY" })).body.error).toMatch(/weekday/);
    expect((await save(HR, { ...base, frequency: "WEEKLY", scheduleDay: 7 })).body.error).toMatch(/weekday/);
    expect((await save(HR, { ...base, frequency: "MONTHLY", scheduleDay: 0 })).body.error).toMatch(/day of the month/);
    expect((await save(HR, { ...base, frequency: "MONTHLY", scheduleDay: 29 })).status).toBe(400);
    expect((await save(HR, { ...base, frequency: "DAILY", recipientIds: ["u-x"] })).body.error).toMatch(/active users of your company/);
    expect((await save(HR, { ...base, frequency: "DAILY", recipientIds: ["u-off"] })).body.error).toMatch(/active users/);
    expect((await save(HR, { ...base, sharedRoles: ["CONTRACTOR"] })).status).toBe(400);
    const own = await save(HR, { ...base, frequency: "DAILY" });
    expect(own.body.report).toMatchObject({ recipientIds: ["u-hr"], scheduleDay: null });
    actAs(HR);
    expect((await deleteSaved(req("DELETE", `/api/reports/saved/${(own.body.report as { id: string }).id}`), ctx((own.body.report as { id: string }).id))).status).toBe(200);
  });

  it("delivers one snapshot per recipient with that recipient's permissions, once per day", async () => {
    const pay = await save(HR, { name: "Pay daily", config: { dataset: "employees", columns: ["employeeCode", "baseSalary"] }, frequency: "DAILY", recipientIds: ["u-hr", "u-hrb", "u-mgr", "u-emp", "u-admin"] });
    expect(pay.status, pay.body.error).toBe(201);
    expect((pay.body.warnings as string[])[0]).toMatch(/u-mgr Person|e-mgr Person/);
    ids.daily = (pay.body.report as { id: string }).id;
    const team = await save(HR, { name: "Team weekly", config: { dataset: "employees", columns: ["employeeCode"] }, frequency: "WEEKLY", scheduleDay: parseDateOnly(todayISO(new Date(), "Asia/Kolkata"))!.getUTCDay(), recipientIds: ["u-mgr"] });
    ids.weekly = (team.body.report as { id: string }).id;

    const now = new Date();
    const first = await runScheduledReports(db, "c", now);
    expect(first).toMatchObject({ snapshots: 4, skipped: 2 });
    const snaps = await db.reportSnapshot.findMany({ where: { reportId: { in: [ids.daily, ids.weekly] } }, orderBy: { runById: "asc" } });
    const byUser = Object.fromEntries(snaps.map((s) => [`${s.reportId === ids.daily ? "pay" : "team"}:${s.runById}`, s]));
    expect(Object.keys(byUser).sort()).toEqual(["pay:u-admin", "pay:u-hr", "pay:u-hrb", "team:u-mgr"]);
    expect(byUser["pay:u-hr"].rowCount).toBe(6);
    expect(byUser["pay:u-hrb"].rowCount).toBe(2); // plant B only
    expect(byUser["pay:u-hrb"].content).toContain('"E-B",45000');
    expect(byUser["pay:u-hrb"].content).not.toContain("E-HR");
    expect(byUser["team:u-mgr"].content.split("\r\n").slice(1).sort()).toEqual(['"E-MGR"', '"E-R1"', '"E-R2"']);
    expect(byUser["pay:u-hr"].expiresAt.getTime() - now.getTime()).toBe(SNAPSHOT_TTL_DAYS * 86_400_000);
    // Recipients are told, with a link; the owner hears about skipped ones.
    const note = await db.notification.findFirst({ where: { userId: "u-hrb", title: "Report ready: Pay daily" } });
    expect(note?.link).toBe(`/reports/builder?report=${ids.daily}&snapshot=${byUser["pay:u-hrb"].id}`);
    expect(await db.notification.count({ where: { userId: "u-hr", body: { contains: "2 recipients were skipped" } } })).toBe(1);
    expect(await db.notification.count({ where: { userId: { in: ["u-mgr", "u-emp"] }, title: "Report ready: Pay daily" } })).toBe(0);

    // Same day again (twice at once): nothing new.
    const again = await Promise.all([runScheduledReports(db, "c", now), runScheduledReports(db, "c", new Date(now.getTime() + 60_000))]);
    expect(again.map((r) => r.snapshots)).toEqual([0, 0]);
    expect(await db.reportSnapshot.count({ where: { reportId: ids.daily } })).toBe(3);
    // The next day the daily one runs again; the weekly one waits.
    const tomorrow = await runScheduledReports(db, "c", new Date(now.getTime() + 86_400_000));
    expect(tomorrow).toMatchObject({ snapshots: 3 });
    expect(await db.reportSnapshot.count({ where: { reportId: ids.weekly } })).toBe(1);
    ids.hrSnap = byUser["pay:u-hr"].id;
    ids.mgrSnap = byUser["team:u-mgr"].id;

    // Registered with the scheduler under its name.
    await import("../src/lib/jobs/scheduled-reports");
    expect(getJob("scheduled-reports")).toMatchObject({ perCompany: true, label: "Scheduled reports" });
  });

  it("lets only the recipient download a snapshot, and answers 410 once expired", async () => {
    const own = await download(HR, ids.daily, ids.hrSnap);
    expect(own.status).toBe(200);
    const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(await own.arrayBuffer());
    expect(text.charCodeAt(0)).toBe(0xfeff);
    expect(text).toContain('"Employee code","Monthly gross"');
    expect((await download(ADMIN, ids.daily, ids.hrSnap)).status).toBe(404); // the admin got their own copy
    expect((await download(HR_B, ids.daily, ids.hrSnap)).status).toBe(404);
    expect((await download(MGR, ids.daily, ids.hrSnap)).status).toBe(404);
    expect((await download(HR, ids.weekly, ids.hrSnap)).status).toBe(404); // wrong report id
    expect((await download(MGR, ids.weekly, ids.mgrSnap)).status).toBe(200);

    // Listing shows only my snapshots.
    actAs(HR);
    const mine = await json(await listSnapshots(req("GET", `/api/reports/saved/${ids.daily}/snapshots`), ctx(ids.daily)));
    expect((mine.body.snapshots as unknown[]).length).toBe(2);
    const detail = await json(await getSaved(req("GET", `/api/reports/saved/${ids.daily}`), ctx(ids.daily)));
    expect((detail.body.snapshots as unknown[]).length).toBe(2);
    // A recipient the report is not shared with still finds it and their own copies.
    actAs(HR_B);
    const theirs = await json(await listSnapshots(req("GET", `/api/reports/saved/${ids.daily}/snapshots`), ctx(ids.daily)));
    expect((theirs.body.snapshots as { id: string }[]).map((s) => s.id)).not.toContain(ids.hrSnap);
    expect((theirs.body.snapshots as unknown[]).length).toBe(2);
    expect(((await json(await listSaved(req("GET", "/api/reports/saved"), undefined))).body.reports as { name: string; canEdit: boolean }[]).find((r) => r.name === "Pay daily")).toMatchObject({ canEdit: false });

    // Losing the permission ends access to old copies too.
    await db.rolePermission.create({ data: { companyId: "c", role: "HR", permission: "employees.pay.view", scope: "NONE" } });
    expect((await download(HR, ids.daily, ids.hrSnap)).status).toBe(403);
    await db.rolePermission.deleteMany({ where: { companyId: "c", role: "HR", permission: "employees.pay.view" } });

    // Expiry: 410, then the job clears the content.
    await db.reportSnapshot.update({ where: { id: ids.hrSnap }, data: { expiresAt: new Date(Date.now() - 1000) } });
    expect((await download(HR, ids.daily, ids.hrSnap)).status).toBe(410);
    const swept = await runScheduledReports(db, "c", new Date(Date.now() + 86_400_000));
    expect(swept.expired).toBeGreaterThanOrEqual(1);
    expect((await db.reportSnapshot.findUniqueOrThrow({ where: { id: ids.hrSnap } })).content).toBe("");
  });

  it("keeps the existing monthly reports API working", async () => {
    actAs(MGR);
    const legacy = await json(await legacyReports(req("GET", "/api/reports?month=2026-11&type=attendance"), undefined));
    expect(legacy.status).toBe(200);
    expect((legacy.body.rows as { employeeCode: string }[]).map((r) => r.employeeCode).sort()).toEqual(["E-MGR", "E-R1", "E-R2"]);
  });
});
