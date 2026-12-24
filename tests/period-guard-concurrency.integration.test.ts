import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PAYROLL_WRITE_OFF, PAYROLL_WRITE_ON, startTestDb, waitForLockWait, type SqlClient as Client, type TestDb } from "./helpers/test-db";

/**
 * Audit D1: row writers hold the payroll period lock SHARED, so writes for
 * different employees in the same company-month no longer serialise or fail
 * each other, while a payroll claim still takes it EXCLUSIVE.
 */
describe("payroll period guard concurrency", () => {
  let t: TestDb;
  let client: Client;

  const connect = (): Promise<Client> => t.connect();
  const serializable = "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE; START TRANSACTION";

  beforeAll(async () => {
    t = await startTestDb("period-guard-concurrency");
    client = await connect();
    await client.query(`INSERT INTO Company (id,name,code,updatedAt) VALUES ('c','Company','C',now());
      INSERT INTO Employee (id,companyId,employeeCode,firstName,lastName,email,dateOfJoining,updatedAt) VALUES
        ('e1','c','E1','First','One','e1@example.test',CURDATE(),now()),
        ('e2','c','E2','Second','Two','e2@example.test',CURDATE(),now());
      INSERT INTO AttendanceRecord (id,companyId,employeeId,date,updatedAt) VALUES
        ('a1','c','e1','2025-06-10',now()), ('a2','c','e2','2025-06-10',now()),
        ('c1','c','e1','2025-07-10',now()), ('l1','c','e1','2025-08-10',now()),
        ('s1','c','e1','2025-09-10',now()), ('w1','c','e1','2025-10-10',now()), ('w2','c','e2','2025-10-10',now())`);
  }, 120_000);

  afterAll(async () => {
    await t?.stop();
  });

  it("lets two serializable transactions update different employees in the same month and both commit", { timeout: 30_000 }, async () => {
    const [first, second] = [await connect(), await connect()];
    try {
      // A blocked second writer fails fast instead of hanging the test.
      await second.query("SET SESSION innodb_lock_wait_timeout = 3");
      await first.query(serializable);
      await second.query(serializable);
      await first.query(`UPDATE AttendanceRecord SET checkOutAt = now(), workedMinutes = 480 WHERE id = 'a1'`);
      // Runs while the first transaction is still open and holds its period lock.
      await second.query(`UPDATE AttendanceRecord SET checkOutAt = now(), workedMinutes = 470 WHERE id = 'a2'`);
      await first.query("COMMIT");
      await second.query("COMMIT");
      const rows = await client.query(`SELECT id, workedMinutes FROM AttendanceRecord WHERE id IN ('a1','a2') ORDER BY id`);
      expect(rows.rows).toEqual([{ id: "a1", workedMinutes: 480 }, { id: "a2", workedMinutes: 470 }]);
    } finally {
      await first.end();
      await second.end();
    }
  });

  it("still refuses writes into a COMPLETED or LOCKED payroll month", async () => {
    await client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('done','c','2025-07','COMPLETED',now()), ('locked','c','2025-08','LOCKED',now())`);
    await expect(client.query(`UPDATE AttendanceRecord SET notes = 'late edit' WHERE id = 'c1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    await expect(client.query(`UPDATE AttendanceRecord SET notes = 'late edit' WHERE id = 'l1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    await expect(client.query(`INSERT INTO AttendanceRecord (id,companyId,employeeId,date,updatedAt) VALUES ('new','c','e2','2025-08-11',now())`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    const serial = await connect();
    try {
      await serial.query(serializable);
      await expect(serial.query(`DELETE FROM AttendanceRecord WHERE id = 'c1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
      await serial.query("ROLLBACK");
    } finally { await serial.end(); }
  });

  it("never lets an older serializable transaction write into a month payroll claimed meanwhile", { timeout: 30_000 }, async () => {
    // PostgreSQL failed the stale snapshot with 40001. InnoDB SERIALIZABLE
    // uses locking reads: the claim started after the stale read waits for it
    // (so the stale write precedes the claim), or the stale write is refused.
    const stale = await connect();
    try {
      await stale.query(serializable);
      await stale.query(`SELECT COUNT(*) FROM PayrollRun`);
      let claim = "pending" as "pending" | "ok" | "failed";
      const claiming = client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('sep','c','2025-09','PROCESSING',now())`)
        .then(() => { claim = "ok"; }, () => { claim = "failed"; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const write = await stale.query(`UPDATE AttendanceRecord SET notes = 'stale' WHERE id = 's1'`).then(() => "ok" as const, () => "refused" as const);
      if (write === "ok") {
        expect(claim).not.toBe("ok");
        await stale.query("COMMIT");
      } else {
        await stale.query("ROLLBACK");
      }
      await claiming;
      if (claim !== "ok") await client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('sep','c','2025-09','PROCESSING',now())`);
    } finally { await stale.end(); }
    // Retried with a fresh snapshot, the write sees the claim and is refused.
    await expect(client.query(`UPDATE AttendanceRecord SET notes = 'retry' WHERE id = 's1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
  });

  it("makes a payroll claim wait for every in-flight writer of the month", { timeout: 30_000 }, async () => {
    const [w1, w2, observer] = [await connect(), await connect(), await connect()];
    try {
      await w1.query("BEGIN");
      await w2.query("BEGIN");
      await w1.query(`UPDATE AttendanceRecord SET notes = 'one' WHERE id = 'w1'`);
      await w2.query(`UPDATE AttendanceRecord SET notes = 'two' WHERE id = 'w2'`);
      let claimed = false;
      const claim = client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('oct','c','2025-10','PROCESSING',now())`).then(() => { claimed = true; });
      if (!(await waitForLockWait(observer, client.threadId))) {
        // Say why: did the claim finish without waiting, or wait on something
        // other than an InnoDB row lock?
        const proc = await observer.query("SELECT STATE, INFO, TIME FROM information_schema.PROCESSLIST WHERE ID = ?", [client.threadId]);
        const trx = await observer.query("SELECT trx_mysql_thread_id, trx_state, trx_query FROM information_schema.INNODB_TRX");
        const locks = await observer.query("SELECT OBJECT_NAME, LOCK_TYPE, LOCK_MODE, LOCK_STATUS, LOCK_DATA, THREAD_ID FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = DATABASE()");
        throw new Error(`claim did not wait: claimed=${claimed} process=${JSON.stringify(proc.rows)} trx=${JSON.stringify(trx.rows)} locks=${JSON.stringify(locks.rows)}`);
      }
      await w1.query("COMMIT");
      await observer.query("SELECT SLEEP(0.2)");
      expect(claimed).toBe(false); // the second writer still holds the month
      await w2.query("COMMIT");
      await claim;
      expect(claimed).toBe(true);
      const notes = await client.query<{ notes: string }>(`SELECT notes FROM AttendanceRecord WHERE id IN ('w1','w2') ORDER BY id`);
      expect(notes.rows.map((r) => r.notes)).toEqual(["one", "two"]);
      await expect(client.query(`UPDATE AttendanceRecord SET notes = 'after' WHERE id = 'w1'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    } finally {
      await w1.end();
      await w2.end();
      await observer.end();
    }
  });

  it("lets payroll's own transaction write into its processing month", async () => {
    await client.query("BEGIN");
    await client.query(PAYROLL_WRITE_ON);
    await client.query(`UPDATE AttendanceRecord SET notes = 'payroll' WHERE id = 'w1'`);
    await client.query(`UPDATE PayrollRun SET status = 'COMPLETED' WHERE id = 'oct'`);
    await client.query(PAYROLL_WRITE_OFF);
    await client.query("COMMIT");
    const row = await client.query(`SELECT notes FROM AttendanceRecord WHERE id = 'w1'`);
    expect(row.rows[0].notes).toBe("payroll");
  });
});
