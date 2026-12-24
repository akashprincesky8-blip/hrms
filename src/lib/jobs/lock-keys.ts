import { registerJob, type JobDb } from "../scheduler";
import { attendanceLockKey } from "../attendance-lock";
import { periodLockKey } from "../db-lock";
import { dateOnlyInTimeZone, isValidTimeZone } from "../utils";

/**
 * Lock-key housekeeping, per company.
 *
 * 1. Pre-creates the HrmsLock rows of the payroll period key
 *    (`period:<companyId>:<YYYY-MM>`) and the attendance lock key
 *    (`attlock:<companyId>:<YYYY-MM>`) for the current and the next month on
 *    the company's calendar (default Asia/Kolkata). The guard triggers then
 *    find the row and simply hold it FOR SHARE, instead of leaving a
 *    HrmsLockIntent row for a key that does not exist yet.
 * 2. Deletes this company's HrmsLockIntent rows of months more than two
 *    months back. A row is only left behind when no exclusive claim of that
 *    key ever followed. Deleting is safe: DELETE waits for a writer still
 *    holding its intent row; it waits at most 2 seconds and the rest is left
 *    for the next run.
 *
 * Every statement runs in autocommit on its own, so nothing here holds a lock
 * longer than one statement. Idempotent.
 */
const MONTH = /^\d{4}-\d{2}$/;
const INTENT_BATCH = 5000;

export function monthOf(date: Date, offset = 0): string {
  const d = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + offset, 1));
  return d.toISOString().slice(0, 7);
}

/** Lock-wait timeout (MySQL 1205), as Prisma surfaces it from a raw statement. */
function isLockWaitTimeout(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown; meta?: { code?: unknown } } | null;
  if (!e) return false;
  if (e.meta?.code === "1205" || e.code === "1205") return true;
  return typeof e.message === "string" && e.message.includes("Lock wait timeout exceeded");
}

export async function ensureLockKeys(db: JobDb, companyId: string, months: string[]): Promise<number> {
  const keys = months.filter((m) => MONTH.test(m)).flatMap((m) => [periodLockKey(companyId, m), attendanceLockKey(companyId, m)]);
  if (!keys.length) return 0;
  // A plain (non-locking) read first: INSERT IGNORE of an existing row would
  // wait behind a payroll run holding that key exclusively.
  const existing = new Set((await db.hrmsLock.findMany({ where: { lockKey: { in: keys } }, select: { lockKey: true } })).map((row) => row.lockKey));
  let created = 0;
  for (const key of keys) {
    if (existing.has(key)) continue;
    created += await db.$executeRaw`INSERT IGNORE INTO HrmsLock (lockKey) VALUES (${key})`;
  }
  return created;
}

/** Delete the company's intent rows of months before `beforeMonth`. Stops (no error) when a live writer holds one. */
export async function purgeStaleIntents(db: JobDb, companyId: string, beforeMonth: string): Promise<{ deleted: number; timedOut: boolean }> {
  if (!MONTH.test(beforeMonth)) throw new Error(`Invalid month ${beforeMonth}`);
  const prefixes = [`period:${companyId}:`, `attlock:${companyId}:`];
  let deleted = 0;
  for (const prefix of prefixes) {
    const length = prefix.length + 7;
    for (;;) {
      // One connection for the session setting, the delete and the reset.
      const outcome = await db.$transaction(async (tx) => {
        const [{ previous }] = await tx.$queryRaw<{ previous: number | bigint }[]>`SELECT @@SESSION.innodb_lock_wait_timeout AS previous`;
        await tx.$executeRaw`SET SESSION innodb_lock_wait_timeout = 2`;
        try {
          const count = await tx.$executeRaw`
            DELETE FROM HrmsLockIntent
            WHERE LEFT(lockKey, ${prefix.length}) = ${prefix} AND CHAR_LENGTH(lockKey) = ${length}
              AND RIGHT(lockKey, 7) < ${beforeMonth}
            LIMIT ${INTENT_BATCH}`;
          return { count, timedOut: false };
        } catch (error) {
          if (!isLockWaitTimeout(error)) throw error;
          return { count: 0, timedOut: true };
        } finally {
          await tx.$executeRawUnsafe(`SET SESSION innodb_lock_wait_timeout = ${Number(previous) || 50}`);
        }
      });
      deleted += outcome.count;
      if (outcome.timedOut) return { deleted, timedOut: true };
      if (outcome.count < INTENT_BATCH) break;
    }
  }
  return { deleted, timedOut: false };
}

export default registerJob({
  name: "lock-keys",
  label: "Lock key housekeeping",
  perCompany: true,
  timeoutMinutes: 10,
  async run({ db, companyId, now }) {
    const company = await db.company.findUnique({ where: { id: companyId! }, select: { timezone: true } });
    const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
    const today = dateOnlyInTimeZone(now, zone);
    const created = await ensureLockKeys(db, companyId!, [monthOf(today), monthOf(today, 1)]);
    const purge = await purgeStaleIntents(db, companyId!, monthOf(today, -2));
    return { keysCreated: created, intentsDeleted: purge.deleted, intentsBusy: purge.timedOut };
  },
});
