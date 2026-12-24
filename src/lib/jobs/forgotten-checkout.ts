import { registerJob, type JobDb } from "../scheduler";
import { writeAudit } from "../audit";
import { resolveShift } from "../attendance";
import { approverUserIds, notifyEmployee, notifyUsers, personName } from "../notify";
import { canCloseOpenCheckIn } from "../punch-window";
import { minutesSinceMidnight } from "../rules";
import { addCalendarDays, dateOnlyInTimeZone, isValidTimeZone } from "../utils";

/** Open check-ins older than this many days are history, not a reminder. */
export const FORGOTTEN_CHECKOUT_LOOKBACK_DAYS = 7;
export const FORGOTTEN_CHECKOUT_ACTION = "FORGOTTEN_CHECKOUT_FLAGGED";
const BATCH = 500;

interface OpenRecord {
  id: string;
  date: Date;
  employeeId: string;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  shiftTypeId: string | null;
  shiftType: { startTime: string; endTime: string } | null;
  employee: { managerId: string | null; employeeCode: string; firstName: string; lastName: string };
}
interface Clock { today: Date; yesterday: Date; now: Date; minute: number }

/**
 * Forgotten checkouts, for one company on its own calendar date.
 *
 * A check-in that no checkout can close any more (canCloseOpenCheckIn in
 * src/lib/punch-window.ts: anything dated before today, except a night shift
 * from yesterday still inside its checkout grace) can only be fixed by a
 * regularization. This job tells the employee to submit one for that date
 * and tells their reporting manager (through the manager's active login; HR
 * and administrators when there is none) once per record.
 *
 * It never changes the attendance record: no automatic checkout, no
 * automatic absence. Records with a pending or approved regularization for
 * that date are left alone, and records older than
 * FORGOTTEN_CHECKOUT_LOOKBACK_DAYS are not flagged, so the first run after
 * an upgrade does not flood anyone with old history.
 *
 * Idempotent: each flagged record gets one FORGOTTEN_CHECKOUT_FLAGGED audit
 * row (entity AttendanceRecord, entityId = the record; looked up through the
 * AuditLog (companyId, entity, entityId) index) written in the same
 * transaction as the notifications, under a per-record advisory lock, so a
 * repeated or overlapping run never notifies twice.
 */
export default registerJob({
  name: "forgotten-checkout",
  label: "Forgotten checkout reminders",
  perCompany: true,
  timeoutMinutes: 30,
  async run({ db, companyId, now }) {
    const company = await db.company.findUnique({ where: { id: companyId! }, select: { timezone: true } });
    const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
    const today = dateOnlyInTimeZone(now, zone);
    const clock: Clock = { today, yesterday: addCalendarDays(today, -1), now, minute: minutesSinceMidnight(now, zone) };

    const totals = { open: 0, closable: 0, regularizing: 0, flagged: 0, notified: 0 };
    let cursor: string | undefined;
    for (;;) {
      const open: OpenRecord[] = await db.attendanceRecord.findMany({
        where: {
          companyId: companyId!, checkInAt: { not: null }, checkOutAt: null,
          date: { lt: today, gte: addCalendarDays(today, -FORGOTTEN_CHECKOUT_LOOKBACK_DAYS) },
        },
        select: {
          id: true, date: true, employeeId: true, checkInAt: true, checkOutAt: true, shiftTypeId: true,
          shiftType: { select: { startTime: true, endTime: true } },
          employee: { select: { managerId: true, employeeCode: true, firstName: true, lastName: true } },
        },
        orderBy: { id: "asc" },
        take: BATCH,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (!open.length) break;
      cursor = open[open.length - 1].id;
      totals.open += open.length;
      const page = await flagRecords(db, companyId!, open, clock);
      totals.closable += page.closable;
      totals.regularizing += page.regularizing;
      totals.flagged += page.flagged;
      totals.notified += page.notified;
      if (open.length < BATCH) break;
    }
    return totals;
  },
});

async function flagRecords(db: JobDb, companyId: string, open: OpenRecord[], clock: Clock) {
  const already = new Set((await db.auditLog.findMany({
    where: { companyId, entity: "AttendanceRecord", entityId: { in: open.map((r) => r.id) }, action: FORGOTTEN_CHECKOUT_ACTION },
    select: { entityId: true },
  })).map((row) => row.entityId));
  const requests = await db.regularizationRequest.findMany({
    where: {
      employee: { companyId }, employeeId: { in: [...new Set(open.map((r) => r.employeeId))] }, status: { in: ["PENDING", "APPROVED"] },
      date: { in: [...new Set(open.map((r) => r.date.getTime()))].map((t) => new Date(t)) },
    },
    select: { employeeId: true, date: true },
  });
  const regularizing = new Set(requests.map((r) => `${r.employeeId}:${r.date.getTime()}`));

  const out = { closable: 0, regularizing: 0, flagged: 0, notified: 0 };
  for (const record of open) {
    if (already.has(record.id)) continue;
    if (regularizing.has(`${record.employeeId}:${record.date.getTime()}`)) { out.regularizing++; continue; }
    // Only yesterday's record can still be closable (a night shift in its
    // grace); its own shift decides, else the shift the employee had that day.
    if (record.date.getTime() === clock.yesterday.getTime()) {
      const shift = record.shiftTypeId ? record.shiftType : await resolveShift(companyId, record.employeeId, record.date);
      const window = shift ? { startTime: shift.startTime, endTime: shift.endTime } : null;
      if (canCloseOpenCheckIn({ ...record, shift: window }, clock.today, clock.now, clock.minute)) { out.closable++; continue; }
    }
    const sent = await flagOne(db, companyId, record);
    if (sent === null) continue;
    out.flagged++;
    out.notified += sent;
  }
  return out;
}

/** Notify and audit one record, once. Returns the notifications written, or null when already flagged / closed. */
function flagOne(db: JobDb, companyId: string, record: OpenRecord): Promise<number | null> {
  const day = record.date.toISOString().slice(0, 10);
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`forgotten-checkout:${record.id}`}))`;
    const flaggedBefore = await tx.auditLog.count({ where: { companyId, entity: "AttendanceRecord", entityId: record.id, action: FORGOTTEN_CHECKOUT_ACTION } });
    if (flaggedBefore) return null;
    // Re-read: a regularization may have closed it since the page was read.
    if (!(await tx.attendanceRecord.count({ where: { id: record.id, companyId, checkOutAt: null } }))) return null;
    let count = await notifyEmployee(tx, companyId, record.employeeId, {
      title: `Checkout missing for ${day}`,
      body: `You checked in on ${day} but no checkout was recorded. Submit a regularization for ${day} so your attendance can be corrected.`,
      link: "/attendance", type: "ATTENDANCE",
    });
    const manager = record.employee.managerId
      ? await tx.user.findFirst({ where: { companyId, isActive: true, employee: { is: { id: record.employee.managerId, companyId } } }, select: { id: true } })
      : null;
    const reviewers = manager ? [manager.id] : await approverUserIds(tx, companyId, record.employeeId, { managers: false });
    count += await notifyUsers(tx, reviewers, {
      title: `Checkout missing: ${personName(record.employee)} (${record.employee.employeeCode}), ${day}`,
      body: `No checkout was recorded for ${day}. The employee has been asked to submit a regularization for ${day}.`,
      link: "/attendance", type: "ATTENDANCE",
    });
    await writeAudit({
      companyId, action: FORGOTTEN_CHECKOUT_ACTION, entity: "AttendanceRecord", entityId: record.id,
      meta: { employeeId: record.employeeId, date: day, notified: count, to: manager ? "MANAGER" : "HR" },
    }, tx);
    return count;
  });
}
