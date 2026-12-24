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
 * Report builder sorting: the sort is applied to the whole (capped) row set
 * before the preview limit cuts it, both for columns sorted in the query and
 * for computed columns sorted in memory; and every dataset column can be
 * sorted on (the pushed-down orderBy is valid Prisma).
 */
const shared = vi.hoisted(() => ({ db: null as unknown as PrismaClient }));
vi.mock("@/lib/db", () => ({ get db() { return shared.db; } }));
vi.mock("@/lib/auth", () => {
  const session = async () => ({ sub: "u-admin", email: "u-admin@example.test", role: "ADMIN", companyId: "c", employeeId: undefined, name: "User", tokenVersion: 0 });
  return { getFreshSession: session, getPunchSession: session, signSession: async () => "test-token", SESSION_COOKIE: "nupurhrms_session", TERMINAL_COOKIE: "nupurhrms_terminal" };
});
vi.mock("@/lib/logger", () => ({ logError: vi.fn(), logInfo: vi.fn() }));

import { DATASETS, DATASET_KEYS, sourceOrderBy, type DatasetKey } from "../src/lib/report-builder";
import { POST as builderRun } from "../src/app/api/reports/builder/route";

type Json = { status: number; body: { error?: string; rows?: Record<string, unknown>[]; truncated?: boolean } };
const req = (body: unknown) => new Request("http://localhost/api/reports/builder", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const run = async (config: unknown, limit?: number): Promise<Json> => {
  const res = await builderRun(req({ config, ...(limit ? { limit } : {}) }), undefined);
  return { status: res.status, body: await res.json() };
};

describe("report builder sorting (database)", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let db: PrismaClient;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-reportsort-"));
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

    await db.company.create({ data: { id: "c", name: "Company", code: "C" } });
    await db.companySettings.create({ data: { companyId: "c", otRuleJson: {}, lateRuleJson: {}, payrollJson: {} } });
    await db.user.create({ data: { id: "u-admin", email: "u-admin@example.test", passwordHash: "x", role: "ADMIN", companyId: "c", isActive: true, mustChangePassword: false } });
    await db.location.create({ data: { id: "plant-a", companyId: "c", name: "Plant A" } });
    // Default order is employeeCode; salaries and names run the other way so
    // a sort applied after the cut would show the wrong rows.
    const people = [
      { code: "E01", first: "Zara", salary: 10000 },
      { code: "E02", first: "Yash", salary: 20000 },
      { code: "E03", first: "Xavi", salary: 30000 },
      { code: "E04", first: "Asha", salary: 40000 },
      { code: "E05", first: "Bina", salary: 50000 },
    ];
    await db.employee.createMany({ data: people.map((p) => ({
      id: `e-${p.code}`, companyId: "c", employeeCode: p.code, firstName: p.first, lastName: "Person", email: `${p.code}@example.test`,
      dateOfJoining: new Date("2020-01-01"), locationId: "plant-a", baseSalary: p.salary,
    })) });
  }, 180_000);

  afterAll(async () => {
    await db?.$disconnect(); await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  }, 120_000);

  it("sorts the whole set before the preview limit (query-sorted column)", async () => {
    const r = await run({ dataset: "employees", columns: ["employeeCode", "baseSalary"], sort: { column: "baseSalary", dir: "desc" } }, 2);
    expect(r.status, r.body.error).toBe(200);
    expect(r.body.rows).toEqual([{ employeeCode: "E05", baseSalary: 50000 }, { employeeCode: "E04", baseSalary: 40000 }]);
    expect(r.body.truncated).toBe(true);
  });

  it("sorts the whole set before the preview limit (computed column)", async () => {
    const r = await run({ dataset: "employees", columns: ["employeeCode", "name"], sort: { column: "name", dir: "asc" } }, 2);
    expect(r.status, r.body.error).toBe(200);
    expect(r.body.rows).toEqual([{ employeeCode: "E04", name: "Asha Person" }, { employeeCode: "E05", name: "Bina Person" }]);
  });

  it("keeps the default order when no sort is asked for", async () => {
    const r = await run({ dataset: "employees", columns: ["employeeCode"] }, 2);
    expect(r.body.rows).toEqual([{ employeeCode: "E01" }, { employeeCode: "E02" }]);
  });

  it("pushes plain-column sorts into the query and leaves computed ones in memory", () => {
    const ds = DATASETS.employees;
    expect(sourceOrderBy(ds, { sort: { column: "plant", dir: "desc" } })).toEqual([{ location: { name: "desc" } }, ...ds.orderBy]);
    expect(sourceOrderBy(ds, { sort: { column: "name", dir: "asc" } })).toEqual(ds.orderBy);
    expect(sourceOrderBy(ds, { groupBy: { fields: ["plant"], aggregates: [{ fn: "count" }] }, sort: { column: "count", dir: "asc" } })).toEqual(ds.orderBy);
  });

  it("can sort every dataset on every column", async () => {
    const period = (key: DatasetKey) => {
      const p = DATASETS[key].period;
      if (!p) return {};
      return { period: p.kind === "month" ? { kind: "month", month: "2026-06" } : { kind: "dates", from: "2026-01-01", to: "2026-03-31" } };
    };
    for (const key of DATASET_KEYS) {
      for (const c of DATASETS[key].columns) {
        for (const dir of ["asc", "desc"] as const) {
          const r = await run({ dataset: key, columns: [c.key], sort: { column: c.key, dir }, ...period(key) }, 5);
          expect(r.status, `${key}.${c.key} ${dir}: ${r.body.error}`).toBe(200);
        }
      }
    }
  }, 240_000);
});
