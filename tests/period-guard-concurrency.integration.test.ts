import { afterAll, beforeAll, describe, expect, it } from "vitest";
import EmbeddedPostgres from "embedded-postgres";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

type Client = ReturnType<EmbeddedPostgres["getPgClient"]>;

/**
 * Audit D1: row writers hold the payroll period lock SHARED, so writes for
 * different employees in the same company-month no longer serialise or fail
 * each other, while a payroll claim still takes it EXCLUSIVE.
 */
describe("payroll period guard concurrency", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: Client;

  async function connect(): Promise<Client> {
    const c = pg.getPgClient();
    await c.connect();
    return c;
  }

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    client = await connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) {
      await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    }
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES
        ('e1','c','E1','First','One','e1@example.test',now(),now()),
        ('e2','c','E2','Second','Two','e2@example.test',now(),now());
      INSERT INTO "AttendanceRecord" (id,"companyId","employeeId",date,"updatedAt") VALUES
        ('a1','c','e1','2025-06-10',now()), ('a2','c','e2','2025-06-10',now()),
        ('c1','c','e1','2025-07-10',now()), ('l1','c','e1','2025-08-10',now()),
        ('s1','c','e1','2025-09-10',now()), ('w1','c','e1','2025-10-10',now()), ('w2','c','e2','2025-10-10',now())`);
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    await pg?.stop();
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  });

  it("lets two serializable transactions update different employees in the same month and both commit", { timeout: 30_000 }, async () => {
    const [first, second] = [await connect(), await connect()];
    try {
      // A blocked second writer fails fast instead of hanging the test.
      await second.query("SET lock_timeout = '3s'");
      await first.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await second.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await first.query(`UPDATE "AttendanceRecord" SET "checkOutAt" = now(), "workedMinutes" = 480 WHERE id = 'a1'`);
      // Runs while the first transaction is still open and holds its period lock.
      await second.query(`UPDATE "AttendanceRecord" SET "checkOutAt" = now(), "workedMinutes" = 470 WHERE id = 'a2'`);
      await first.query("COMMIT");
      await second.query("COMMIT");
      const rows = await client.query(`SELECT id, "workedMinutes" FROM "AttendanceRecord" WHERE id IN ('a1','a2') ORDER BY id`);
      expect(rows.rows).toEqual([{ id: "a1", workedMinutes: 480 }, { id: "a2", workedMinutes: 470 }]);
    } finally {
      await first.end();
      await second.end();
    }
  });

  it("still refuses writes into a COMPLETED or LOCKED payroll month", async () => {
    await client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('done','c','2025-07','COMPLETED',now()), ('locked','c','2025-08','LOCKED',now())`);
    await expect(client.query(`UPDATE "AttendanceRecord" SET notes = 'late edit' WHERE id = 'c1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    await expect(client.query(`UPDATE "AttendanceRecord" SET notes = 'late edit' WHERE id = 'l1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    await expect(client.query(`INSERT INTO "AttendanceRecord" (id,"companyId","employeeId",date,"updatedAt") VALUES ('new','c','e2','2025-08-11',now())`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    const serializable = await connect();
    try {
      await serializable.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await expect(serializable.query(`DELETE FROM "AttendanceRecord" WHERE id = 'c1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
      await serializable.query("ROLLBACK");
    } finally { await serializable.end(); }
  });

  it("rejects a stale serializable snapshot after payroll claims a month whose guard row already existed", async () => {
    const stale = await connect();
    try {
      await stale.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await stale.query(`SELECT count(*) FROM "PayrollRun"`);
      await client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('sep','c','2025-09','PROCESSING',now())`);
      await expect(stale.query(`UPDATE "AttendanceRecord" SET notes = 'stale' WHERE id = 's1'`)).rejects.toMatchObject({ code: "40001" });
      await stale.query("ROLLBACK");
    } finally { await stale.end(); }
    // Retried with a fresh snapshot, the write sees the claim and is refused.
    await expect(client.query(`UPDATE "AttendanceRecord" SET notes = 'retry' WHERE id = 's1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
  });

  it("makes a payroll claim wait for every in-flight writer of the month", { timeout: 30_000 }, async () => {
    const [w1, w2, observer] = [await connect(), await connect(), await connect()];
    try {
      await w1.query("BEGIN");
      await w2.query("BEGIN");
      await w1.query(`UPDATE "AttendanceRecord" SET notes = 'one' WHERE id = 'w1'`);
      await w2.query(`UPDATE "AttendanceRecord" SET notes = 'two' WHERE id = 'w2'`);
      let claimed = false;
      const claim = client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('oct','c','2025-10','PROCESSING',now())`).then(() => { claimed = true; });
      await observer.query("SELECT pg_sleep(0.2)");
      const waiting = await observer.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'advisory' AND query LIKE '%oct%'`);
      expect(waiting.rows[0].n).toBe(1);
      await w1.query("COMMIT");
      await observer.query("SELECT pg_sleep(0.2)");
      expect(claimed).toBe(false); // the second writer still holds the month
      await w2.query("COMMIT");
      await claim;
      expect(claimed).toBe(true);
      const notes = await client.query(`SELECT notes FROM "AttendanceRecord" WHERE id IN ('w1','w2') ORDER BY id`);
      expect(notes.rows.map((r: { notes: string }) => r.notes)).toEqual(["one", "two"]);
      await expect(client.query(`UPDATE "AttendanceRecord" SET notes = 'after' WHERE id = 'w1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    } finally {
      await w1.end();
      await w2.end();
      await observer.end();
    }
  });

  it("lets payroll's own transaction write into its processing month", async () => {
    await client.query("BEGIN");
    await client.query("SELECT set_config('hrms.payroll_write', 'on', true)");
    await client.query(`UPDATE "AttendanceRecord" SET notes = 'payroll' WHERE id = 'w1'`);
    await client.query(`UPDATE "PayrollRun" SET status = 'COMPLETED' WHERE id = 'oct'`);
    await client.query("COMMIT");
    const row = await client.query(`SELECT notes FROM "AttendanceRecord" WHERE id = 'w1'`);
    expect(row.rows[0].notes).toBe("payroll");
  });
});
