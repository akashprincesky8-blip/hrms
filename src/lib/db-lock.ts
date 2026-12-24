import type { Prisma } from "@prisma/client";
import { db } from "./db";

/**
 * Transaction-scoped named locks on MySQL (the replacement for PostgreSQL's
 * pg_advisory_xact_lock / hrms_period_lock(_shared)).
 *
 * Each key is a row of `HrmsLock`. Exclusive: CALL hrms_lock_claim (mysql_guards
 * migration) - INSERT ... ON DUPLICATE KEY UPDATE, an X lock at once - then it
 * locks and deletes the key's HrmsLockIntent rows. Shared: the row is created
 * outside the transaction if missing, then SELECT ... FOR SHARE. InnoDB
 * releases row locks at COMMIT/ROLLBACK, so the lock lives exactly as long as
 * the transaction, like an xact advisory lock. Shared holders run together;
 * an exclusive holder (e.g. locking a payroll period) waits for all of them
 * and blocks new ones.
 *
 * Only call these inside an interactive transaction (`db.$transaction(async
 * (tx) => ...)`): outside one, autocommit releases the lock at once.
 *
 * Database triggers hold the same keys through hrms_lock_share: FOR SHARE of
 * the HrmsLock row, or, when the row does not exist yet, a per-connection
 * HrmsLockIntent row that hrms_lock_claim waits on. Triggers never insert into
 * HrmsLock (MySQL would then X-lock it and serialise all writers).
 */
type Tx = Pick<Prisma.TransactionClient, "$executeRaw" | "$executeRawUnsafe" | "$queryRaw">;

/** Longest key HrmsLock.lockKey holds (VARCHAR(255)). */
export const LOCK_KEY_MAX = 255;

export type LockMode = "exclusive" | "shared";

export async function lockKey(tx: Tx, key: string, mode: LockMode = "exclusive"): Promise<void> {
  if (!key || key.length > LOCK_KEY_MAX) throw new Error(`Invalid lock key (1-${LOCK_KEY_MAX} characters): ${key.slice(0, 40)}`);
  if (mode === "shared") {
    // Make sure the row exists first, committed at once on its own connection
    // (autocommit, outside this transaction): transactions run READ COMMITTED
    // (see db.ts), where a locking read on a missing key takes no gap lock,
    // and inserting it inside the transaction would X-lock the new row and
    // make every other shared holder wait. Then a shared record lock: shared
    // holders coexist, the exclusive ODKU below waits for all of them.
    await db.$executeRaw`INSERT IGNORE INTO HrmsLock (lockKey) VALUES (${key})`;
    await tx.$queryRaw`SELECT lockKey FROM HrmsLock WHERE lockKey = ${key} FOR SHARE`;
  } else {
    // hrms_lock_claim (mysql_guards migration) X-locks the row in one step
    // (ON DUPLICATE KEY UPDATE: no S -> X upgrade, which would deadlock with
    // 1213 under contention), then locks and removes the key's HrmsLockIntent
    // rows, so it also waits for trigger writers that took the key before
    // its HrmsLock row existed.
    await tx.$executeRaw`CALL hrms_lock_claim(${key})`;
  }
}

/** Payroll/attendance period key shared with the period-guard triggers. */
export const periodLockKey = (companyId: string, month: string) => `period:${companyId}:${month}`;

/**
 * Run `fn` with a transaction flag that the guard triggers read (the MySQL
 * stand-in for PostgreSQL's transaction-local `set_config(..., true)`).
 *
 * The flag is a row in `HrmsTxFlag` keyed by this connection, written inside
 * the transaction: it is visible only to this transaction, it disappears on
 * ROLLBACK by itself, and it is deleted again before `fn`'s result is
 * returned so it is never committed. A session variable would be unsafe here:
 * if the transaction failed between setting and clearing it, the pooled
 * connection would keep the flag and the next transaction on it would bypass
 * the guards. Triggers check
 * `EXISTS (SELECT 1 FROM HrmsTxFlag WHERE connId = CONNECTION_ID() AND flag = '<name>')`.
 */
export async function withTxFlag<T>(tx: Tx, name: "payroll_write", fn: () => Promise<T>): Promise<T> {
  await tx.$executeRaw`INSERT IGNORE INTO HrmsTxFlag (connId, flag) VALUES (CONNECTION_ID(), ${name})`;
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    // The transaction rolls back anyway (which removes the row); don't let a
    // failing cleanup hide the original error.
    await tx.$executeRaw`DELETE FROM HrmsTxFlag WHERE connId = CONNECTION_ID() AND flag = ${name}`.catch(() => undefined);
    throw error;
  }
  // If this fails the transaction fails and rolls back: the flag is never committed.
  await tx.$executeRaw`DELETE FROM HrmsTxFlag WHERE connId = CONNECTION_ID() AND flag = ${name}`;
  return result;
}
