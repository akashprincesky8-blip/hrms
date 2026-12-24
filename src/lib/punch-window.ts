/**
 * Which open check-in a checkout may still close, and what a punch screen
 * should offer. Pure (no database): shared by the punch pipeline
 * (src/lib/punch.ts), the kiosk status endpoint and the terminal screen.
 */
import { inOvernightTail, shiftWindow } from "./rules";

/** Checkouts older than this are refused by performCheckOut. */
export const MAX_OPEN_CHECK_IN_MS = 36 * 60 * 60 * 1000;
/**
 * How long after a night shift's scheduled end its check-in can still be
 * closed by a checkout. Later than this a forgotten checkout is left for HR
 * (the screen offers IN and the server explains the open check-in) instead of
 * closing the night with a whole extra day of hours.
 */
export const NIGHT_CHECKOUT_GRACE_MINUTES = 12 * 60;

export interface KioskRecordState {
  date: Date;
  checkInAt: Date | null;
  checkOutAt: Date | null;
  shift: { startTime: string; endTime: string } | null;
}

const fresh = (checkInAt: Date, now: Date) => now.getTime() - checkInAt.getTime() <= MAX_OPEN_CHECK_IN_MS;

/**
 * Whether an open check-in (no checkout) can still be closed by a checkout
 * now. Today's record can (while not older than MAX_OPEN_CHECK_IN_MS).
 * Yesterday's only when its shift runs past midnight and now is before that
 * shift's end + NIGHT_CHECKOUT_GRACE_MINUTES: a day shift left open
 * overnight is a forgotten checkout for HR to regularize, not 24 hours of
 * work. Anything older never can.
 */
export function canCloseOpenCheckIn(
  record: { date: Date; checkInAt: Date | null; checkOutAt?: Date | null; shift: { startTime: string; endTime: string } | null },
  today: Date,
  now: Date,
  minuteOfDay: number,
): boolean {
  if (!record.checkInAt || record.checkOutAt) return false;
  if (!fresh(record.checkInAt, now)) return false;
  if (record.date.getTime() === today.getTime()) return true;
  const yesterday = today.getTime() - 24 * 60 * 60 * 1000;
  if (record.date.getTime() !== yesterday || !record.shift) return false;
  const window = shiftWindow(record.shift.startTime, record.shift.endTime);
  if (window.end <= 24 * 60) return false;
  return minuteOfDay < Math.min(24 * 60, window.end - 24 * 60 + NIGHT_CHECKOUT_GRACE_MINUTES);
}

/**
 * What the kiosk should offer an employee right now, from their records dated
 * today and yesterday (company timezone). Mirrors the punch pipeline:
 *  - performCheckOut closes an open check-in from today, else yesterday's
 *    night shift (canCloseOpenCheckIn);
 *  - performCheckIn attributes a punch in the overnight tail of yesterday's
 *    shift to yesterday (inOvernightTail).
 * So a night-shift worker who checked in last night is reported as "in" and
 * is offered OUT, instead of the kiosk sending IN and getting a 409.
 * Returns null when there is nothing to report (no punch yet).
 */
export function kioskPunchState(
  records: { today?: KioskRecordState | null; yesterday?: KioskRecordState | null },
  now: Date,
  minuteOfDay: number,
): { checkedIn: boolean; checkedOut: boolean } | null {
  const { today, yesterday } = records;
  if (today?.checkInAt && !today.checkOutAt && fresh(today.checkInAt, now)) return { checkedIn: true, checkedOut: false };
  if (yesterday?.checkInAt && yesterday.shift) {
    const todayDate = today?.date ?? new Date(yesterday.date.getTime() + 24 * 60 * 60 * 1000);
    if (canCloseOpenCheckIn(yesterday, todayDate, now, minuteOfDay)) return { checkedIn: true, checkedOut: false };
    // Inside the tail a new IN would be attributed to yesterday's record.
    if (inOvernightTail(yesterday.shift, minuteOfDay)) return { checkedIn: true, checkedOut: !!yesterday.checkOutAt };
  }
  if (today) return { checkedIn: !!today.checkInAt, checkedOut: !!today.checkOutAt };
  return null;
}
