import { db } from "./db";
import type { Prisma, ShiftType } from "@prisma/client";
import {
  aggregateLateMonth,
  computeLateArrival,
  computeOvertime,
  effectiveLateMinutes,
  graceMinutesForShift,
  isWeekOff,
  minutesSinceMidnight,
  shiftWindow,
  DEFAULT_LATE_RULES,
  DEFAULT_OT_RULES,
  DEFAULT_PAYROLL_RULES,
  type LateRules,
  type OvertimeRules,
  type PayrollRules,
} from "./rules";
import { isValidTimeZone, minutesBetween, monthStart, weekStart } from "./utils";

export interface ResolvedSettings {
  otRules: OvertimeRules;
  lateRules: LateRules;
  payrollRules: PayrollRules;
  weekOffDay: number;
  timezone: string;
  enforceGeoFence: boolean;
}

function asRules<T>(value: unknown, fallback: T): T {
  if (value && typeof value === "object") return { ...fallback, ...(value as object) } as T;
  return fallback;
}

export async function getCompanySettings(companyId: string, client: Pick<Prisma.TransactionClient, "company"> = db): Promise<ResolvedSettings> {
  const company = await client.company.findUnique({
    where: { id: companyId },
    include: { settings: true },
  });
  const settings = company?.settings;
  const countryPreset = company?.country === "IN" ? "IN" : "NONE";
  return {
    otRules: asRules<OvertimeRules>(settings?.otRuleJson, DEFAULT_OT_RULES),
    lateRules: asRules<LateRules>(settings?.lateRuleJson, DEFAULT_LATE_RULES),
    payrollRules: asRules<PayrollRules>(settings?.payrollJson, { ...DEFAULT_PAYROLL_RULES, countryPreset }),
    weekOffDay: settings?.weekOffDays ?? 0,
    // A corrupt stored timezone must not crash every punch; fall back to the
    // product default (PATCH /api/settings validates new values).
    timezone: company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata",
    enforceGeoFence: settings?.enforceGeoFence ?? false,
  };
}

export async function isHoliday(companyId: string, date: Date): Promise<boolean> {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const holiday = await db.holiday.findUnique({
    where: { companyId_date: { companyId, date: day } },
  });
  return !!holiday;
}

/** Resolve the effective shift for an employee on a calendar date: roster → default → company first shift. */
export async function resolveShift(companyId: string, employeeId: string, date: Date): Promise<ShiftType | null> {
  const dayStart = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 86_399_999);

  const assignment = await db.shiftAssignment.findFirst({
    where: {
      employeeId,
      employee: { companyId },
      startDate: { lte: dayEnd },
      OR: [{ endDate: null }, { endDate: { gte: dayStart } }],
    },
    orderBy: { startDate: "desc" },
    include: { shiftType: true },
  });
  if (assignment?.shiftType.companyId === companyId) return assignment.shiftType;

  const employee = await db.employee.findFirst({
    where: { id: employeeId, companyId },
    include: { defaultShift: true },
  });
  if (employee?.defaultShift?.companyId === companyId) return employee.defaultShift;

  return db.shiftType.findFirst({ where: { companyId }, orderBy: { code: "asc" } });
}

export interface PunchComputation {
  status: "PRESENT" | "LATE" | "HALF_DAY" | "HOLIDAY" | "WEEK_OFF";
  lateMinutes: number;
  earlyLeaveMinutes: number;
  workedMinutes: number;
  otMinutes: number;
  otType: "WEEKDAY" | "WEEK_OFF" | "HOLIDAY" | "NIGHT" | null;
  otMultiplier: number;
  isEscalation: boolean;
  notes: string | null;
}

/** Compute attendance consistently for live punches and regularization approvals. */
export async function computePunchPair(opts: {
  companyId: string;
  employeeId: string;
  date: Date;
  shift: ShiftType | null;
  checkInAt: Date;
  checkOutAt: Date;
  settings: ResolvedSettings;
  existingLateCountThisMonth: number;
}): Promise<PunchComputation> {
  const { settings, shift } = opts;
  const holiday = await isHoliday(opts.companyId, opts.date);
  const weekOff = isWeekOff(opts.date, settings.weekOffDay) && (!shift || shift.workingDays < 7);
  const workedMinutes = minutesBetween(opts.checkInAt, opts.checkOutAt);

  const win = shift
    ? shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes)
    : { start: 9 * 60, end: 17 * 60 + 30, scheduledMinutes: 8 * 60 + 30 };
  // A shift's own grace period overrides the company default for its punches.
  const lateRulesForShift: LateRules = {
    ...settings.lateRules,
    graceMinutes: graceMinutesForShift(shift?.graceMinutes, settings.lateRules.graceMinutes),
  };
  const late = computeLateArrival(
    win.start,
    opts.checkInAt,
    lateRulesForShift,
    opts.existingLateCountThisMonth,
    settings.timezone,
    win.end,
  );

  let earlyLeaveMinutes = 0;
  if (shift) {
    const outMinutes = minutesSinceMidnight(opts.checkOutAt, settings.timezone);
    const outAdjusted = outMinutes < win.start ? outMinutes + 24 * 60 : outMinutes;
    earlyLeaveMinutes = Math.max(0, win.end - outAdjusted);
  }

  // Caps need prior paid/payable usage, not just the current punch.
  const payableStatuses = settings.otRules.requirePreApproval
    ? ["APPROVED", "PAID"]
    : ["AUTO_DRAFT", "APPROVED", "PAID"];
  const week = weekStart(opts.date);
  const month = monthStart(opts.date.toISOString().slice(0, 7));
  const [weekUsage, monthUsage] = await Promise.all([
    db.overtimeLog.aggregate({
      where: {
        employeeId: opts.employeeId,
        companyId: opts.companyId,
        date: { gte: week, lt: opts.date },
        status: { in: payableStatuses as never },
      },
      _sum: { actualMinutes: true },
    }),
    db.overtimeLog.aggregate({
      where: {
        employeeId: opts.employeeId,
        companyId: opts.companyId,
        date: { gte: month, lt: opts.date },
        status: { in: payableStatuses as never },
      },
      _sum: { actualMinutes: true },
    }),
  ]);

  const ot = computeOvertime({
    shiftStart: win.start,
    scheduledMinutes: win.scheduledMinutes,
    workedMinutes,
    checkInDate: opts.date,
    isHoliday: holiday,
    isWeekOff: weekOff,
    isNightShift: !!shift?.isNightShift,
    rules: settings.otRules,
    otMinutesUsedWeek: weekUsage._sum.actualMinutes ?? 0,
    otMinutesUsedMonth: monthUsage._sum.actualMinutes ?? 0,
  });

  let status: PunchComputation["status"] = late.isLate ? "LATE" : "PRESENT";
  if (shift && workedMinutes > 0 && workedMinutes < Math.round(win.scheduledMinutes / 2)) status = "HALF_DAY";
  if (holiday) status = "HOLIDAY";
  else if (weekOff) status = "WEEK_OFF";

  const notes: string[] = [];
  if (holiday) notes.push("Worked on holiday");
  if (weekOff) notes.push("Worked on week-off");
  if (ot.capped) notes.push("Overtime limited by the configured daily, weekly, or monthly cap");
  if (late.isEscalation) notes.push(`Late-mark escalation: ${opts.existingLateCountThisMonth + 1} this month`);

  return {
    status,
    lateMinutes: late.lateMinutes,
    earlyLeaveMinutes,
    workedMinutes,
    otMinutes: ot.cappedOtMinutes,
    otType: ot.cappedOtMinutes > 0 ? ot.otType : null,
    otMultiplier: ot.multiplier,
    isEscalation: late.isEscalation,
    notes: notes.length ? notes.join("; ") : null,
  };
}

export async function monthlyLateSummary(employeeId: string, start: Date, end: Date, rules: LateRules, dailyRate: number) {
  const records = await db.attendanceRecord.findMany({
    where: { employeeId, date: { gte: start, lte: end } },
    select: { lateMinutes: true, status: true, shiftType: { select: { graceMinutes: true } } },
  });
  const effective = records.map((record) =>
    effectiveLateMinutes(record.lateMinutes, graceMinutesForShift(record.shiftType?.graceMinutes, rules.graceMinutes)),
  );
  return { ...aggregateLateMonth(effective, rules, dailyRate), records };
}

// ---------- Payroll period locking ----------

/**
 * A payroll month that is COMPLETED (or LOCKED) is immutable: attendance,
 * regularization, overtime and leave mutations for dates inside it are
 * rejected so payslips can never diverge from the records behind them.
 */
export async function isPayrollMonthLocked(companyId: string, month: string): Promise<boolean> {
  const run = await db.payrollRun.findFirst({
    where: { companyId, month, status: { in: ["PROCESSING", "COMPLETED", "LOCKED"] } },
    select: { id: true },
  });
  return !!run;
}

export async function isDateInLockedPayroll(companyId: string, date: Date): Promise<boolean> {
  return isPayrollMonthLocked(companyId, date.toISOString().slice(0, 7));
}

export async function isRangeInLockedPayroll(companyId: string, start: Date, end: Date): Promise<boolean> {
  const run = await db.payrollRun.findFirst({
    where: {
      companyId,
      month: { gte: start.toISOString().slice(0, 7), lte: end.toISOString().slice(0, 7) },
      status: { in: ["PROCESSING", "COMPLETED", "LOCKED"] },
    },
    select: { id: true },
  });
  return !!run;
}

export const PAYROLL_LOCKED_MESSAGE = "This date falls in a payroll month that is processing or completed and cannot be changed";

export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (value: number) => (value * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

/** Coordinates are device attestations, not tamper-proof proof of presence. */
export async function checkPunchGeoFence(
  companyId: string,
  employeeId: string,
  lat: number | undefined,
  lng: number | undefined,
  enforce: boolean,
): Promise<{ allowed: boolean; note: string | null; error?: string }> {
  const employee = await db.employee.findFirst({
    where: { id: employeeId, companyId },
    include: { location: true },
  });
  const location = employee?.location;
  if (!location || location.geoLat == null || location.geoLng == null) return { allowed: true, note: null };
  if (lat == null || lng == null) {
    return enforce
      ? { allowed: false, note: null, error: "Location is required to punch at your assigned site" }
      : { allowed: true, note: "Device location was not supplied" };
  }
  const distance = distanceMeters(lat, lng, location.geoLat, location.geoLng);
  if (distance <= location.geoFenceRadiusM) return { allowed: true, note: null };
  const message = `Punched ${distance}m outside the geo-fence of ${location.name}`;
  return enforce ? { allowed: false, note: message, error: message } : { allowed: true, note: message };
}
