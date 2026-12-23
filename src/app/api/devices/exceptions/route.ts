import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { getCompanySettings } from "@/lib/attendance";
import { deviceScopeWhere, NO_CHECK_IN_MESSAGE } from "@/lib/punch-log";
import { addCalendarDays, dateOnlyInTimeZone, monthEnd, monthStart } from "@/lib/utils";
import { validMonth } from "@/lib/validation";

/**
 * Missing / duplicate punch report for a month (plant-scoped):
 *   IN_WITHOUT_OUT       a check-in that was never closed
 *   OUT_WITHOUT_IN       a check-out with no check-in (record, or a machine OUT that could not be applied)
 *   PUNCH_ON_ABSENT_DAY  punches on a day still marked absent or on leave
 *   DUPLICATE            repeated punches inside the duplicate window
 *   PUNCH_ERROR          a punch the system could not apply (locked period, leave, ...)
 * plus the machine codes that match no employee.
 */
type ExceptionType = "IN_WITHOUT_OUT" | "OUT_WITHOUT_IN" | "PUNCH_ON_ABSENT_DAY" | "DUPLICATE" | "PUNCH_ERROR";
const MAX_ROWS = 2000;
/** A check-in this recent may still be an ongoing shift, not a missed OUT. */
const STILL_AT_WORK_MS = 16 * 60 * 60 * 1000;

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "attendance.view", "PLANT");
  const month = new URL(req.url).searchParams.get("month") ?? "";
  if (!validMonth(month)) return jsonError("month must be in YYYY-MM format");
  const settings = await getCompanySettings(session.companyId);
  const tz = settings.timezone;
  const first = monthStart(month);
  const last = dateOnlyInTimeZone(monthEnd(month), "UTC");
  const employeeWhere = { companyId: session.companyId, AND: [await scopedEmployeeWhere(session, scope)] };
  const now = new Date();

  const [records, logs, unmatchedLogs] = await Promise.all([
    db.attendanceRecord.findMany({
      where: {
        companyId: session.companyId, date: { gte: first, lte: last }, employee: employeeWhere,
        OR: [
          { checkInAt: { not: null }, checkOutAt: null },
          { checkInAt: null, checkOutAt: { not: null } },
          { status: { in: ["ABSENT", "ON_LEAVE"] } },
        ],
      },
      select: { id: true, date: true, status: true, checkInAt: true, checkOutAt: true, employeeId: true },
      take: 20000,
    }),
    db.punchLog.findMany({
      where: {
        companyId: session.companyId, employee: employeeWhere,
        punchedAt: { gte: addCalendarDays(first, -1), lt: addCalendarDays(last, 2) },
        status: { in: ["DUPLICATE", "ERROR", "PROCESSED", "PENDING"] },
      },
      select: { id: true, employeeId: true, punchedAt: true, status: true, error: true, direction: true, attendanceId: true, device: { select: { code: true } } },
      take: 50000,
    }),
    db.punchLog.findMany({
      where: {
        companyId: session.companyId, status: "UNMATCHED", device: await deviceScopeWhere(session, scope),
        punchedAt: { gte: addCalendarDays(first, -1), lt: addCalendarDays(last, 2) },
      },
      select: { employeeCode: true, punchedAt: true, device: { select: { code: true } } },
      take: 50000,
    }),
  ]);

  const inMonth = (d: Date) => d >= first && d <= last;
  const dayOf = (d: Date) => dateOnlyInTimeZone(d, tz);
  const recordDate = new Map(records.map((r) => [r.id, r.date]));
  // A night-shift OUT belongs to the day of its record, not its calendar date.
  const linked = [...new Set(logs.map((l) => l.attendanceId).filter((id): id is string => !!id && !recordDate.has(id)))];
  if (linked.length) {
    for (const r of await db.attendanceRecord.findMany({ where: { id: { in: linked }, companyId: session.companyId }, select: { id: true, date: true } })) recordDate.set(r.id, r.date);
  }
  const logDate = (l: { punchedAt: Date; attendanceId: string | null }) => (l.attendanceId && recordDate.get(l.attendanceId)) || dayOf(l.punchedAt);

  const employeeIds = [...new Set([...records.map((r) => r.employeeId), ...logs.map((l) => l.employeeId!)])];
  const employees = employeeIds.length
    ? await db.employee.findMany({ where: { id: { in: employeeIds } }, select: { id: true, employeeCode: true, firstName: true, lastName: true } })
    : [];
  const byId = new Map(employees.map((e) => [e.id, { id: e.id, code: e.employeeCode, name: `${e.firstName} ${e.lastName}` }]));

  type Row = { type: ExceptionType; employee: { id: string; code: string; name: string } | null; date: string; detail: string; count: number };
  const rows: Row[] = [];
  const push = (type: ExceptionType, employeeId: string, date: Date, detail: string, count = 1) =>
    rows.push({ type, employee: byId.get(employeeId) ?? null, date: date.toISOString().slice(0, 10), detail, count });

  const punchDays = new Map<string, number>();
  for (const l of logs) {
    if (l.status === "DUPLICATE") continue;
    const key = `${l.employeeId}|${logDate(l).toISOString().slice(0, 10)}`;
    punchDays.set(key, (punchDays.get(key) ?? 0) + 1);
  }
  for (const r of records) {
    const key = `${r.employeeId}|${r.date.toISOString().slice(0, 10)}`;
    if (r.checkInAt && !r.checkOutAt && now.getTime() - r.checkInAt.getTime() > STILL_AT_WORK_MS) push("IN_WITHOUT_OUT", r.employeeId, r.date, "Checked in, no check-out recorded");
    if (!r.checkInAt && r.checkOutAt) push("OUT_WITHOUT_IN", r.employeeId, r.date, "Checked out, no check-in recorded");
    if ((r.status === "ABSENT" || r.status === "ON_LEAVE") && punchDays.get(key)) {
      push("PUNCH_ON_ABSENT_DAY", r.employeeId, r.date, `Marked ${r.status === "ABSENT" ? "absent" : "on leave"} but has ${punchDays.get(key)} punch(es)`, punchDays.get(key));
    }
  }
  const duplicates = new Map<string, { employeeId: string; date: Date; count: number }>();
  for (const l of logs) {
    const date = logDate(l);
    if (!inMonth(date)) continue;
    if (l.status === "DUPLICATE") {
      const key = `${l.employeeId}|${date.toISOString()}`;
      const entry = duplicates.get(key) ?? { employeeId: l.employeeId!, date, count: 0 };
      entry.count++;
      duplicates.set(key, entry);
    } else if (l.status === "ERROR") {
      const at = new Intl.DateTimeFormat("en-IN", { timeZone: tz, hour: "2-digit", minute: "2-digit", hour12: false }).format(l.punchedAt);
      const device = l.device?.code ? ` on ${l.device.code}` : "";
      if (l.error === NO_CHECK_IN_MESSAGE) push("OUT_WITHOUT_IN", l.employeeId!, date, `OUT punch at ${at}${device} with no check-in`);
      else push("PUNCH_ERROR", l.employeeId!, date, `${l.direction} punch at ${at}${device} not applied: ${l.error ?? "error"}`);
    }
  }
  for (const d of duplicates.values()) push("DUPLICATE", d.employeeId, d.date, `${d.count} repeated punch(es) ignored`, d.count);

  const unmatched = new Map<string, { employeeCode: string; count: number; firstAt: Date; lastAt: Date; devices: Set<string> }>();
  for (const l of unmatchedLogs) {
    if (!inMonth(dayOf(l.punchedAt))) continue;
    const code = l.employeeCode ?? "";
    const entry = unmatched.get(code) ?? { employeeCode: code, count: 0, firstAt: l.punchedAt, lastAt: l.punchedAt, devices: new Set<string>() };
    entry.count++;
    if (l.punchedAt < entry.firstAt) entry.firstAt = l.punchedAt;
    if (l.punchedAt > entry.lastAt) entry.lastAt = l.punchedAt;
    if (l.device?.code) entry.devices.add(l.device.code);
    unmatched.set(code, entry);
  }

  rows.sort((a, b) => a.date.localeCompare(b.date) || (a.employee?.code ?? "").localeCompare(b.employee?.code ?? "") || a.type.localeCompare(b.type));
  const summary = Object.fromEntries((["IN_WITHOUT_OUT", "OUT_WITHOUT_IN", "PUNCH_ON_ABSENT_DAY", "DUPLICATE", "PUNCH_ERROR"] as const).map((t) => [t, rows.filter((r) => r.type === t).length]));
  return Response.json({
    month,
    summary: { ...summary, UNMATCHED_CODES: unmatched.size },
    truncated: rows.length > MAX_ROWS,
    rows: rows.slice(0, MAX_ROWS),
    unmatched: [...unmatched.values()].sort((a, b) => b.count - a.count).map((u) => ({ ...u, devices: [...u.devices] })),
  });
});
