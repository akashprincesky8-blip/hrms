import { afterAll, beforeAll, describe, expect, it } from "vitest";
import EmbeddedPostgres from "embedded-postgres";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";

// Exercises the real migration and PostgreSQL locking without relying on a
// developer's database. These tests deliberately use separate connections.
describe("payroll period database guards", () => {
  let pg: EmbeddedPostgres;
  let dir: string;
  let client: ReturnType<EmbeddedPostgres["getPgClient"]>;

  beforeAll(async () => {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    dir = await mkdtemp(join(tmpdir(), "hrms-test-"));
    pg = new EmbeddedPostgres({ databaseDir: join(dir, "db"), user: "postgres", password: "test", port, persistent: true /* we delete the temp dir ourselves, with retries */, autoRehydrateSymlinks: true, onLog: () => {}, onError: () => {} });
    await pg.initialise();
    await pg.start();
    client = pg.getPgClient();
    await client.connect();
    const root = join(process.cwd(), "prisma/migrations");
    for (const name of (await readdir(root)).filter((n) => /^\d/.test(n)).sort()) {
      await client.query(await readFile(join(root, name, "migration.sql"), "utf8"));
    }
    await client.query(`INSERT INTO "Company" (id,name,code,"updatedAt") VALUES ('c','Company','C',now());
      INSERT INTO "Employee" (id,"companyId","employeeCode","firstName","lastName",email,"dateOfJoining","updatedAt") VALUES ('e','c','E','First','Last','e@example.test',now(),now())`);
  }, 120_000); // initdb + migrations take longer on Windows runners

  afterAll(async () => {
    await client?.end();
    await pg?.stop();
    // Windows can hold the data directory briefly after postgres exits.
    if (dir) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }).catch(() => {});
  });

  it("blocks period mutations while processing and permits payroll materialization only within its transaction", async () => {
    await client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('p','c','2025-01','PROCESSING',now())`);
    const insert = `INSERT INTO "AttendanceRecord" (id,"companyId","employeeId",date,"updatedAt") VALUES ('a','c','e','2025-01-10',now())`;
    await expect(client.query(insert)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    await client.query("BEGIN");
    await client.query("SELECT set_config('hrms.payroll_write', 'on', true)");
    await client.query(insert);
    await client.query("COMMIT");
    await expect(client.query(`UPDATE "AttendanceRecord" SET notes='changed' WHERE id='a'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
  });

  it("waits for an in-flight attendance write before claiming payroll", { timeout: 30_000 }, async () => {
    const writer = pg.getPgClient();
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(`INSERT INTO "AttendanceRecord" (id,"companyId","employeeId",date,"updatedAt") VALUES ('a3','c','e','2025-03-10',now())`);
      let claimed = false;
      const claim = client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('p3','c','2025-03','PROCESSING',now())`).then(() => { claimed = true; });
      // Wait for PostgreSQL to report the blocked connection, not a fixed sleep.
      const observer = pg.getPgClient();
      await observer.connect();
      try {
        await observer.query("SELECT pg_sleep(0.1)");
        const waiting = await observer.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event = 'advisory' AND query LIKE '%p3%'`);
        expect(waiting.rows[0].n).toBeGreaterThan(0);
        expect(claimed).toBe(false);
      } finally { await observer.end(); }
      await writer.query("COMMIT");
      await claim;
      const result = await client.query(`SELECT id FROM "AttendanceRecord" WHERE id='a3'`);
      expect(result.rowCount).toBe(1);
    } finally { await writer.end(); }
  });

  it("rejects an old serializable snapshot after payroll claims the period", async () => {
    const stale = pg.getPgClient();
    await stale.connect();
    try {
      await stale.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      await stale.query('SELECT count(*) FROM "PayrollRun"');
      await client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('p2','c','2025-02','PROCESSING',now())`);
      await expect(stale.query(`INSERT INTO "AttendanceRecord" (id,"companyId","employeeId",date,"updatedAt") VALUES ('a2','c','e','2025-02-01',now())`)).rejects.toThrow();
      await stale.query("ROLLBACK");
    } finally { await stale.end(); }
  });
  it("does not delete a run that completed after the stale check", async () => {
    await client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('stale','c','2025-04','PROCESSING',now() - interval '1 hour')`);
    const old = await client.query(`SELECT "updatedAt" FROM "PayrollRun" WHERE id='stale'`);
    await client.query(`UPDATE "PayrollRun" SET status='COMPLETED', "updatedAt"=now() WHERE id='stale'`);
    const deleted = await client.query(`DELETE FROM "PayrollRun" WHERE id='stale' AND status='PROCESSING' AND "updatedAt"=$1`, [old.rows[0].updatedAt]);
    expect(deleted.rowCount).toBe(0);
  });

  it("rolls back payroll output when the audit write fails", async () => {
    await client.query(`INSERT INTO "PayrollRun" (id,"companyId",month,status,"updatedAt") VALUES ('audit-run','c','2025-05','PROCESSING',now())`);
    await client.query("BEGIN");
    await client.query("SELECT set_config('hrms.payroll_write', 'on', true)");
    await client.query(`INSERT INTO "AttendanceRecord" (id,"companyId","employeeId",date,"updatedAt") VALUES ('audit-att','c','e','2025-05-01',now())`);
    await expect(client.query(`INSERT INTO "AuditLog" (id,action,entity) VALUES ('broken',NULL,'PayrollRun')`)).rejects.toThrow();
    await client.query("ROLLBACK");
    const result = await client.query(`SELECT id FROM "AttendanceRecord" WHERE id='audit-att'`);
    expect(result.rowCount).toBe(0);
  });

  it("allows only one sender to claim an invoice and retains an uncertain claim", async () => {
    await client.query(`INSERT INTO "Client" (id,"companyId",code,name,"updatedAt") VALUES ('client','c','C1','Client',now());
      INSERT INTO "Invoice" (id,"companyId","clientId",number,date,status,subtotal,total,"updatedAt") VALUES ('inv','c','client','I1','2025-01-01','ISSUED',100,100,now())`);
    const contender = pg.getPgClient();
    await contender.connect();
    try {
      const sql = `UPDATE "Invoice" SET "tallySyncClaimId"=$1, "tallySyncClaimedAt"=now() WHERE id='inv' AND "tallySyncClaimId" IS NULL AND "tallySyncedAt" IS NULL`;
      const results = await Promise.all([client.query(sql, ["first"]), contender.query(sql, ["second"])]);
      expect(results.map((r: { rowCount: number | null }) => r.rowCount).sort()).toEqual([0, 1]);
      const stored = await client.query(`SELECT "tallySyncClaimId", "tallySyncedAt" FROM "Invoice" WHERE id='inv'`);
      expect(stored.rows[0].tallySyncClaimId).toBeTruthy();
      expect(stored.rows[0].tallySyncedAt).toBeNull();
    } finally { await contender.end(); }
  });

});
