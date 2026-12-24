import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PAYROLL_WRITE_OFF, PAYROLL_WRITE_ON, startTestDb, waitForLockWait, type TestDb, type SqlClient } from "./helpers/test-db";

// Exercises the real migrations and MySQL (InnoDB) locking without relying on a
// developer's database. These tests deliberately use separate connections.
describe("payroll period database guards", () => {
  let t: TestDb;
  let client: SqlClient;

  beforeAll(async () => {
    t = await startTestDb("payroll-period");
    client = await t.connect();
    await client.query(`INSERT INTO Company (id,name,code,updatedAt) VALUES ('c','Company','C',now());
      INSERT INTO Employee (id,companyId,employeeCode,firstName,lastName,email,dateOfJoining,updatedAt) VALUES ('e','c','E','First','Last','e@example.test',CURDATE(),now())`);
  }, 120_000); // migrations take longer on Windows runners

  afterAll(async () => {
    await t?.stop();
  });

  it("blocks period mutations while processing and permits payroll materialization only within its transaction", async () => {
    await client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('p','c','2025-01','PROCESSING',now())`);
    const insert = `INSERT INTO AttendanceRecord (id,companyId,employeeId,date,updatedAt) VALUES ('a','c','e','2025-01-10',now())`;
    await expect(client.query(insert)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    await client.query("BEGIN");
    await client.query(PAYROLL_WRITE_ON);
    await client.query(insert);
    await client.query(PAYROLL_WRITE_OFF);
    await client.query("COMMIT");
    await expect(client.query(`UPDATE AttendanceRecord SET notes='changed' WHERE id='a'`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
  });

  it("waits for an in-flight attendance write before claiming payroll", { timeout: 30_000 }, async () => {
    const writer = await t.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(`INSERT INTO AttendanceRecord (id,companyId,employeeId,date,updatedAt) VALUES ('a3','c','e','2025-03-10',now())`);
      let claimed = false;
      const claim = client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('p3','c','2025-03','PROCESSING',now())`).then(() => { claimed = true; });
      // Wait for InnoDB to report the claim blocked on a lock, not a fixed sleep.
      const observer = await t.connect();
      try {
        expect(await waitForLockWait(observer, client.threadId)).toBe(true);
        expect(claimed).toBe(false);
      } finally { await observer.end(); }
      await writer.query("COMMIT");
      await claim;
      const result = await client.query(`SELECT id FROM AttendanceRecord WHERE id='a3'`);
      expect(result.rowCount).toBe(1);
    } finally { await writer.end(); }
  });

  it("never lets an old serializable transaction write into a period payroll claimed meanwhile", { timeout: 30_000 }, async () => {
    // PostgreSQL rejected the stale snapshot's write outright. InnoDB's
    // SERIALIZABLE takes locking reads instead, so the claim that started
    // after the stale read either waits for it (the write then precedes the
    // claim) or the stale write is refused (deadlock victim / period locked).
    // Either way no attendance row lands in a period after payroll claimed it.
    const stale = await t.connect();
    try {
      await stale.query("SET TRANSACTION ISOLATION LEVEL SERIALIZABLE");
      await stale.query("START TRANSACTION");
      await stale.query("SELECT COUNT(*) FROM PayrollRun");
      let claim = "pending" as "pending" | "ok" | "failed";
      const claiming = client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('p2','c','2025-02','PROCESSING',now())`)
        .then(() => { claim = "ok"; }, () => { claim = "failed"; });
      await new Promise((resolve) => setTimeout(resolve, 300));
      const write = await stale.query(`INSERT INTO AttendanceRecord (id,companyId,employeeId,date,updatedAt) VALUES ('a2','c','e','2025-02-01',now())`).then(() => "ok" as const, () => "refused" as const);
      if (write === "ok") {
        // The write may only stand if the claim has not got in ahead of it.
        expect(claim).not.toBe("ok");
        await stale.query("COMMIT");
      } else {
        await stale.query("ROLLBACK");
      }
      await claiming;
      const period = await client.query<{ n: number }>(`SELECT COUNT(*) AS n FROM PayrollRun WHERE id='p2'`);
      if (Number(period.rows[0].n) === 0) await client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('p2','c','2025-02','PROCESSING',now())`);
      // Once the claim has committed, the period is closed to further writes.
      await expect(stale.query(`INSERT INTO AttendanceRecord (id,companyId,employeeId,date,updatedAt) VALUES ('a2b','c','e','2025-02-02',now())`)).rejects.toThrow("HRMS_PAYROLL_PERIOD_LOCKED");
    } finally { await stale.end(); }
  });
  it("does not delete a run that completed after the stale check", async () => {
    await client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('stale','c','2025-04','PROCESSING',NOW(3) - INTERVAL 1 HOUR)`);
    const old = await client.query(`SELECT updatedAt FROM PayrollRun WHERE id='stale'`);
    await client.query(`UPDATE PayrollRun SET status='COMPLETED', updatedAt=now() WHERE id='stale'`);
    const deleted = await client.query(`DELETE FROM PayrollRun WHERE id='stale' AND status='PROCESSING' AND updatedAt=?`, [old.rows[0].updatedAt]);
    expect(deleted.rowCount).toBe(0);
  });

  it("rolls back payroll output when the audit write fails", async () => {
    await client.query(`INSERT INTO PayrollRun (id,companyId,month,status,updatedAt) VALUES ('audit-run','c','2025-05','PROCESSING',now())`);
    await client.query("BEGIN");
    await client.query(PAYROLL_WRITE_ON);
    await client.query(`INSERT INTO AttendanceRecord (id,companyId,employeeId,date,updatedAt) VALUES ('audit-att','c','e','2025-05-01',now())`);
    await expect(client.query(`INSERT INTO AuditLog (id,action,entity) VALUES ('broken',NULL,'PayrollRun')`)).rejects.toThrow();
    await client.query("ROLLBACK"); // also discards the flag row
    const result = await client.query(`SELECT id FROM AttendanceRecord WHERE id='audit-att'`);
    expect(result.rowCount).toBe(0);
  });

  it("allows only one sender to claim an invoice and retains an uncertain claim", async () => {
    await client.query(`INSERT INTO Client (id,companyId,code,name,updatedAt) VALUES ('client','c','C1','Client',now());
      INSERT INTO Invoice (id,companyId,clientId,number,date,status,subtotal,total,updatedAt) VALUES ('inv','c','client','I1','2025-01-01','ISSUED',100,100,now())`);
    const contender = await t.connect();
    try {
      const sql = `UPDATE Invoice SET tallySyncClaimId=?, tallySyncClaimedAt=now() WHERE id='inv' AND tallySyncClaimId IS NULL AND tallySyncedAt IS NULL`;
      const results = await Promise.all([client.query(sql, ["first"]), contender.query(sql, ["second"])]);
      expect(results.map((r: { rowCount: number | null }) => r.rowCount).sort()).toEqual([0, 1]);
      const stored = await client.query(`SELECT tallySyncClaimId, tallySyncedAt FROM Invoice WHERE id='inv'`);
      expect(stored.rows[0].tallySyncClaimId).toBeTruthy();
      expect(stored.rows[0].tallySyncedAt).toBeNull();
    } finally { await contender.end(); }
  });

});
