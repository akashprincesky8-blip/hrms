import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { authenticateDevice, KIOSK_STATUS_LIMIT } from "@/lib/kiosk";
import { addCalendarDays, dateOnlyInTimeZone, parseDateOnly } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";
import { minutesSinceMidnight } from "@/lib/rules";
import { kioskPunchState, type KioskRecordState } from "@/lib/punch";
import { logInfo } from "@/lib/logger";

/**
 * Current punch state for the enrolled roster, used by the kiosk to decide
 * whether a face belongs to a check-in or a check-out.
 *
 * Without `?date=` (or with today's date) the answer is computed *now*, in the
 * company timezone, with the same attribution rules as the punch pipeline: an
 * open night-shift check-in from yesterday is reported as "checked in", so the
 * kiosk offers OUT instead of sending an IN the server would refuse. A kiosk
 * left running past midnight therefore never works from a stale date.
 * An explicit past/future `?date=` returns that day's flags only.
 *
 * Only the "has punched" flags are returned — never times, hours or salary —
 * because this screen sits in a public part of the office.
 */
export const GET = handle(async (req: Request) => {
  const device = await authenticateDevice(req);
  const url = new URL(req.url);
  const dateParam = url.searchParams.get("date");
  const settings = await getCompanySettings(device.companyId);
  const now = new Date();
  const today = dateOnlyInTimeZone(now, settings.timezone);
  const date = dateParam ? parseDateOnly(dateParam) : today;
  if (!date) return jsonError("Invalid date");
  const headers = { "Cache-Control": "private, no-store" };

  if (date.getTime() !== today.getTime()) {
    const records = await db.attendanceRecord.findMany({
      where: { companyId: device.companyId, date },
      select: { employeeId: true, checkInAt: true, checkOutAt: true },
      orderBy: { employeeId: "asc" },
      take: KIOSK_STATUS_LIMIT + 1,
    });
    const truncated = records.length > KIOSK_STATUS_LIMIT;
    if (truncated) logInfo("kiosk", "Kiosk status truncated", { deviceId: device.id, companyId: device.companyId, limit: KIOSK_STATUS_LIMIT });
    return Response.json(
      {
        date: date.toISOString().slice(0, 10),
        truncated,
        rows: records.slice(0, KIOSK_STATUS_LIMIT).map((r) => ({ employeeId: r.employeeId, checkedIn: !!r.checkInAt, checkedOut: !!r.checkOutAt })),
      },
      { headers },
    );
  }

  const yesterday = addCalendarDays(today, -1);
  const records = await db.attendanceRecord.findMany({
    where: { companyId: device.companyId, date: { in: [today, yesterday] } },
    select: { employeeId: true, date: true, checkInAt: true, checkOutAt: true, shiftType: { select: { startTime: true, endTime: true } } },
    orderBy: [{ date: "desc" }, { employeeId: "asc" }],
    take: KIOSK_STATUS_LIMIT + 1,
  });
  const truncated = records.length > KIOSK_STATUS_LIMIT;
  if (truncated) logInfo("kiosk", "Kiosk status truncated", { deviceId: device.id, companyId: device.companyId, limit: KIOSK_STATUS_LIMIT });

  const byEmployee = new Map<string, { today?: KioskRecordState; yesterday?: KioskRecordState }>();
  for (const r of records.slice(0, KIOSK_STATUS_LIMIT)) {
    const entry = byEmployee.get(r.employeeId) ?? {};
    const state: KioskRecordState = { date: r.date, checkInAt: r.checkInAt, checkOutAt: r.checkOutAt, shift: r.shiftType };
    if (r.date.getTime() === today.getTime()) entry.today = state;
    else entry.yesterday = state;
    byEmployee.set(r.employeeId, entry);
  }
  const minute = minutesSinceMidnight(now, settings.timezone);
  const rows: { employeeId: string; checkedIn: boolean; checkedOut: boolean }[] = [];
  for (const [employeeId, entry] of byEmployee) {
    const state = kioskPunchState(entry, now, minute);
    if (state) rows.push({ employeeId, ...state });
  }
  return Response.json({ date: today.toISOString().slice(0, 10), truncated, rows }, { headers });
});
