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
 * Suspension markers in GET /api/attendance: additive `suspended` on each
 * record plus `suspendedDays` / `suspendedEmployees`, always inside the
 * viewer's existing scope (own register, or company-wide for ADMIN/HR).
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient, role: "EMPLOYEE", sub: "u-s1", employeeId: "s1" as string | null }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => ({
  getFreshSession: async () => ({ sub: shared.sub, email: "user@example.test", role: shared.role, companyId: "c", employeeId: shared.employeeId, name: "User", tokenVersion: 0, loginMethod: "password" }),
  getPunchSession: async () => ({ sub: shared.sub, loginMethod: "password" }),
  signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal",
}));
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { GET as attendanceList } from "../src/app/api/attendance/route";

type Body = {
  records: { employeeId: string; date: string; status: string; own: boolean; remainingLate: number; suspended: boolean }[];
  isApprover: boolean; month: string; total: number;
  suspendedDays: string[];
  suspendedEmployees: { employeeId: string; employeeCode: string; name: string; days: string[] }[];
};
const as = (role: string, sub: string, employeeId: string | null) => { shared.role = role; shared.sub = sub; shared.employeeId = employeeId; };
const get = async (query: string): Promise<Body> => {
  const response = await attendanceList(new Request(`http://localhost/api/attendance?${query}`), undefined);
  expect(response.status, await response.clone().text()).toBe(200);
  return response.json();
};
const d = (day: string) => new Date(day);
const range = (from: number, to: number, month = "2025-06") => Array.from({ length: to - from + 1 }, (_, i) => `${month}-${String(from + i).padStart(2, "0")}`);

describe("suspension marker in the attendance register", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-attendance-suspension-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise(); await pg.start();
    client = pg.getPgClient(); await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now()), ('c2','Other','O',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES
        ('s1','c','S1','Suspended','One','s1@example.test','2020-01-01',now()),
        ('s2','c','S2','Suspended','Two','s2@example.test','2020-01-01',now()),
        ('w1','c','W1','Worker','One','w1@example.test','2020-01-01',now()),
        ('x1','c2','X1','Other','Company','x1@example.test','2020-01-01',now());`);
    const require = createRequire(import.meta.url);
    const generated = require(join(process.cwd(), "node_modules/.prisma/route-test-client")) as { PrismaClient: new (options: unknown) => PrismaClient };
    shared.db = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:test@localhost:${port}/postgres` }) });
    const db = shared.db;
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {} } });

    // s1 absent (no record) while suspended 20 May - 10 June, ABSENT records on 9-10 June.
    await db.attendanceRecord.createMany({ data: [
      ...range(9, 12).map((date) => ({ companyId: "c", employeeId: "s1", date: d(date), status: (date <= "2025-06-10" ? "ABSENT" : "PRESENT") as "ABSENT" | "PRESENT" })),
      ...range(1, 3).map((date) => ({ companyId: "c", employeeId: "w1", date: d(date), status: "PRESENT" as const })),
    ] });

    const kase = (id: string, companyId: string, employeeId: string, data: Record<string, unknown>) => ({ id, companyId, employeeId, caseNo: id.toUpperCase(), category: "Misconduct", incidentDate: d("2025-05-01"), description: "Test case", createdById: "u", action: "SUSPENSION" as const, ...data });
    await db.disciplinaryCase.createMany({ data: [
      kase("dc-1", "c", "s1", { status: "DECIDED", actionFrom: d("2025-05-20"), actionTo: d("2025-06-10") }),
      // Under appeal: still served, so still marked.
      kase("dc-2", "c", "s2", { status: "APPEALED", actionFrom: d("2025-06-25"), actionTo: d("2025-07-05") }),
      // Not in force: proposed only, or withdrawn.
      kase("dc-3", "c", "w1", { status: "ENQUIRY", actionFrom: d("2025-06-01"), actionTo: d("2025-06-03") }),
      kase("dc-4", "c", "w1", { status: "WITHDRAWN", actionFrom: d("2025-06-01"), actionTo: d("2025-06-03") }),
      kase("dc-5", "c2", "x1", { status: "DECIDED", actionFrom: d("2025-06-01"), actionTo: d("2025-06-30") }),
    ] });
  }, 180_000);

  afterAll(async () => {
    await shared.db?.$disconnect(); await client?.end(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("an employee sees their own suspended days, also those with no record, and the existing fields are unchanged", async () => {
    as("EMPLOYEE", "u-s1", "s1");
    const body = await get("month=2025-06&self=1");
    expect(body.isApprover).toBe(false);
    expect(body.suspendedDays).toEqual(range(1, 10));
    expect(body.suspendedEmployees).toEqual([]);
    expect(body.records.map((r) => [r.date.slice(0, 10), r.status, r.own, r.suspended])).toEqual([
      ["2025-06-12", "PRESENT", true, false],
      ["2025-06-11", "PRESENT", true, false],
      ["2025-06-10", "ABSENT", true, true],
      ["2025-06-09", "ABSENT", true, true],
    ]);
    expect(body.records[0]).toHaveProperty("remainingLate");
    expect(body.total).toBe(4);

    const may = await get("month=2025-05");
    expect(may.suspendedDays).toEqual(range(20, 31, "2025-05"));
  });

  it("an employee without a case, or with only a proposed or withdrawn one, sees nothing", async () => {
    as("EMPLOYEE", "u-w1", "w1");
    const body = await get("month=2025-06");
    expect(body.suspendedDays).toEqual([]);
    expect(body.suspendedEmployees).toEqual([]);
    expect(body.records.every((r) => r.employeeId === "w1" && !r.suspended)).toBe(true);
  });

  it("a manager's register stays their own: no one else's suspension is shown", async () => {
    as("MANAGER", "u-w1", "w1");
    const body = await get("month=2025-06");
    expect(body.isApprover).toBe(false);
    expect(body.suspendedDays).toEqual([]);
    expect(body.suspendedEmployees).toEqual([]);
  });

  it("HR sees everyone suspended in the month in their company, including a suspension under appeal", async () => {
    as("HR", "u-hr", null);
    const body = await get("month=2025-06");
    expect(body.isApprover).toBe(true);
    expect(body.suspendedDays).toEqual([]);
    expect(body.suspendedEmployees).toEqual([
      { employeeId: "s1", employeeCode: "S1", name: "Suspended One", days: range(1, 10) },
      { employeeId: "s2", employeeCode: "S2", name: "Suspended Two", days: range(25, 30) },
    ]);
    const marked = body.records.filter((r) => r.suspended).map((r) => `${r.employeeId}:${r.date.slice(0, 10)}`).sort();
    expect(marked).toEqual(["s1:2025-06-09", "s1:2025-06-10"]);

    const july = await get("month=2025-07");
    expect(july.suspendedEmployees).toEqual([{ employeeId: "s2", employeeCode: "S2", name: "Suspended Two", days: range(1, 5, "2025-07") }]);
  });

  it("HR filtering one employee gets that employee's days", async () => {
    as("ADMIN", "u-admin", null);
    const body = await get("month=2025-06&employeeId=s2");
    expect(body.suspendedDays).toEqual(range(25, 30));
    expect(body.suspendedEmployees).toEqual([]);
    expect((await attendanceList(new Request("http://localhost/api/attendance?month=2025-06&employeeId=x1"), undefined)).status).toBe(404);
  });
});
