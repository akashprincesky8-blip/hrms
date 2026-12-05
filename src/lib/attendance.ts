import { db } from "./db";
import type { ShiftType } from "@prisma/client";
import {
  aggregateLateMonth,
  computeLateArrival,
  computeOvertime,
  isWeekOff,
  shiftWindow,
  type LateRules,
  type OvertimeRules,
} from "./rules";
import { minutesBetween } from "./utils";

export interface ResolvedSettings {
  otRules: OvertimeRules;
  lateRules: LateRules;
  weekOffDay: number;
}

function asRules<T>(value: unknown, fallback: T): T {
  if (value && typeof value === "object") return { ...fallback, ...(value as object) } as T;
  return fallback;
}

export async function getCompanySettings(companyId: string): Promise<ResolvedSettings> {
  const settings = await db.companySettings.findUnique({ where: { companyId } });
  return {
    otRules: asRules<OvertimeRules>(settings?.otRuleJson, {
      enabled: true,
      minMinutesPerBlock: 30,
      roundingMinutes: 15,
      weekdayMultiplier: 1.5,
      weekOffMultiplier: 2,
      holidayMultiplier: 2,
      nightShiftExtra: 0.1,
      dailyCapHours: 4,
      weeklyCapHours: 14,
      monthlyCapHours: 50,
      requirePreApproval: false,
      autoDetectFromAttendance: true,
    }),
    lateRules: asRules<LateRules>(settings?.lateRuleJson, {
      graceMinutes: 10,
      lateMarksBeforeHalfDay: 3,
      deductionType: "NONE",
      perMinuteAmount: 0,
      lateMarkAmount: 100,
      escalationAfterCount: 5,
      allowRegularization: true,
    }),
    weekOffDay: settings?.weekOffDays ?? 0,
  };
}

export async function isHoliday(companyId: string, date: Date): Promise<boolean> {
  const start = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const holiday = await db.holiday.findUnique({
    where: { companyId_date: { companyId, date: start } },
  });
  return !!holiday;
}

/** Resolve the effective shift for an employee on a date: roster → default → company first shift. */
export async function resolveShift(companyId: string, employeeId: string, date: Date): Promise<ShiftType | null> {
  const dayStart = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const dayEnd = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 23, 59, 59);

  const assignment = await db.shiftAssignment.findFirst({
    where: { employeeId, startDate: { lte: dayEnd }, OR: [{ endDate: null }, { endDate: { gte: dayStart } }] },
    orderBy: { startDate: "desc" },
    include: { shiftType: true },
  });
  if (assignment) return assignment.shiftType;

  const employee = await db.employee.findUnique({ where: { id: employeeId }, include: { defaultShift: true } });
  if (employee?.defaultShift) return employee.defaultShift;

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

/**
 * Compute the full attendance picture for a check-in / check-out pair.
 * Used by check-out and by regularization approvals so both paths stay consistent.
 */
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
  const weekOff = shift ? isWeekOff(opts.date, settings.weekOffDay) && shift.workingDays < 7 : isWeekOff(opts.date, settings.weekOffDay);

  const workedMinutes = minutesBetween(opts.checkInAt, opts.checkOutAt);

  // Late arrival
  const win = shift ? shiftWindow(shift.startTime, shift.endTime) : { start: 9 * 60, scheduledMinutes: 8 * 60 + 30 };
  const late = computeLateArrival(win.start, opts.checkInAt, settings.lateRules, opts.existingLateCountThisMonth);

  // Early leave
  let earlyLeaveMinutes = 0;
  if (shift) {
    const expectedEndMin = win.start + win.scheduledMinutes;
    const outMinutes = opts.checkOutAt.getHours() * 60 + opts.checkOutAt.getMinutes();
    // account for overnight shifts
    const outAdj = outMinutes < win.start ? outMinutes + 24 * 60 : outMinutes;
    earlyLeaveMinutes = Math.max(0, expectedEndMin - outAdj);
  }

  // Overtime
  const ot = computeOvertime({
    shiftStart: win.start,
    scheduledMinutes: win.scheduledMinutes,
    workedMinutes,
    checkInDate: opts.date,
    isHoliday: holiday,
    isWeekOff: weekOff,
    isNightShift: !!shift?.isNightShift,
    rules: settings.otRules,
  });

  // Status
  let status: PunchComputation["status"] = late.isLate ? "LATE" : "PRESENT";
  if (shift) {
    const halfThreshold = Math.round(win.scheduledMinutes / 2);
    if (workedMinutes > 0 && workedMinutes < halfThreshold) status = "HALF_DAY";
  }
  if (holiday) status = "HOLIDAY";
  else if (weekOff) status = "WEEK_OFF";

  const notes: string[] = [];
  if (holiday) notes.push("Worked on holiday");
  if (weekOff) notes.push("Worked on week-off");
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

/** Monthly late aggregation for one employee (used by payroll + reports). */
export async function monthlyLateSummary(employeeId: string, monthStart: Date, monthEnd: Date, rules: LateRules, dailyRate: number) {
  const records = await db.attendanceRecord.findMany({
    where: { employeeId, date: { gte: monthStart, lte: monthEnd } },
    select: { lateMinutes: true, status: true },
  });
  const effective = records.map((r) => Math.max(0, r.lateMinutes - rules.graceMinutes));
  const summary = aggregateLateMonth(effective, rules, dailyRate);
  return { ...summary, records };
}

/** Geo-fence check: returns distance in meters if coordinates are available, else null. */
export function distanceMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const toRad = (v: number) => (v * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}
