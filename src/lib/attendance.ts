import { db } from "./db";
import type { OvertimeStatus, Prisma, ShiftType } from "@prisma/client";
import {
  aggregateLateMonth,
  computeLateArrival,
  computeOvertime,
  effectiveLateMinutes,
  graceMinutesForShift,
  minHalfDayMinutes,
  netPunchMinutes,
  minutesSinceMidnight,
  shiftWindow,
  upgradePayrollRules,
  DEFAULT_LATE_RULES,
  DEFAULT_OT_RULES,
  DEFAULT_PAYROLL_RULES,
  type LateRules,
  type OvertimeRules,
  type PayrollRules,
} from "./rules";
import { dateOnlyInTimeZone, isValidTimeZone, minutesBetween, monthStart, weekStart } from "./utils";
import { chooseDayShift, dayIsWeekOff, parsePattern, rotationShiftIdOn, type DayShift } from "./shift-rotation";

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
    payrollRules: upgradePayrollRules(asRules<PayrollRules>(settings?.payrollJson, { ...DEFAULT_PAYROLL_RULES, countryPreset })),
    weekOffDay: settings?.weekOffDays ?? 0,
    // A corrupt stored timezone must not crash every punch; fall back to the
    // product default (PATCH /api/settings validates new values).
    timezone: company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata",
    enforceGeoFence: settings?.enforceGeoFence ?? false,
  };
}

export interface HolidayHit { id: string; name: string; isPaid: boolean; scope: "COMPANY" | "PLANT"; locationId: string | null }

/**
 * The holiday on a date: the company holiday, or (with an employee) a plant
 * holiday of that employee's plant. A plant holiday never applies elsewhere.
 */
export async function holidayOn(companyId: string, date: Date, employeeId?: string | null, client: Pick<Prisma.TransactionClient, "holiday" | "plantHoliday" | "employee"> = db): Promise<HolidayHit | null> {
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const holiday = await client.holiday.findUnique({ where: { companyId_date: { companyId, date: day } } });
  if (holiday) return { id: holiday.id, name: holiday.name, isPaid: holiday.isPaid, scope: "COMPANY", locationId: null };
  if (!employeeId) return null;
  const employee = await client.employee.findFirst({ where: { id: employeeId, companyId }, select: { locationId: true } });
  if (!employee?.locationId) return null;
  const plant = await client.plantHoliday.findUnique({ where: { locationId_date: { locationId: employee.locationId, date: day } } });
  if (!plant || plant.companyId !== companyId) return null;
  return { id: plant.id, name: plant.name, isPaid: plant.isPaid, scope: "PLANT", locationId: plant.locationId };
}

/** Company holiday on a date; pass the employee to include their plant's holidays. */
export async function isHoliday(companyId: string, date: Date, employeeId?: string | null): Promise<boolean> {
  return !!(await holidayOn(companyId, date, employeeId));
}

/**
 * Resolve an employee's day: site assignment → roster → rotation → default
 * shift → company first shift (rules in src/lib/shift-rotation.ts). `weekOff`
 * is the rotation's answer, or null when the company weekly off applies.
 */
export async function resolveDay(companyId: string, employeeId: string, date: Date): Promise<DayShift<ShiftType>> {
  const dayStart = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayEnd = new Date(dayStart.getTime() + 86_399_999);

  const site = await assignedSite(companyId, employeeId, dayStart);
  const [assignment, cover, employee] = await Promise.all([
    db.shiftAssignment.findFirst({
      where: {
        employeeId,
        employee: { companyId },
        startDate: { lte: dayEnd },
        OR: [{ endDate: null }, { endDate: { gte: dayStart } }],
      },
      orderBy: [{ startDate: "desc" }, { createdAt: "desc" }],
      include: { shiftType: true },
    }),
    db.rotationAssignment.findFirst({
      where: { employeeId, employee: { companyId }, rotation: { companyId }, startDate: { lte: dayEnd }, OR: [{ endDate: null }, { endDate: { gte: dayStart } }] },
      orderBy: { startDate: "desc" },
      include: { rotation: { select: { patternJson: true } } },
    }),
    db.employee.findFirst({ where: { id: employeeId, companyId }, include: { defaultShift: true } }),
  ]);
  const rotationShiftId = cover ? rotationShiftIdOn(parsePattern(cover.rotation.patternJson), cover, dayStart) : undefined;
  const rotationShift = rotationShiftId ? await db.shiftType.findFirst({ where: { id: rotationShiftId, companyId } }) : null;
  const defaultShift = employee?.defaultShift?.companyId === companyId ? employee.defaultShift : null;
  const needsFallback = !defaultShift && !(site?.shift.companyId === companyId) && !(assignment?.shiftType.companyId === companyId) && !rotationShift;
  const fallback = needsFallback ? await db.shiftType.findFirst({ where: { companyId }, orderBy: { code: "asc" } }) : null;

  return chooseDayShift<ShiftType>({
    site: site?.shift.companyId === companyId ? site.shift : null,
    roster: assignment?.shiftType.companyId === companyId ? { startDate: assignment.startDate, endDate: assignment.endDate, shift: assignment.shiftType } : null,
    rotation: cover && rotationShiftId !== undefined ? { startDate: cover.startDate, shiftTypeId: rotationShiftId, shift: rotationShift } : null,
    defaultShift,
    fallback,
  });
}

/** Resolve the effective shift for an employee on a calendar date (see resolveDay). */
export async function resolveShift(companyId: string, employeeId: string, date: Date): Promise<ShiftType | null> {
  return (await resolveDay(companyId, employeeId, date)).shift;
}

/**
 * Whether the date is the employee's week-off: their rotation decides while
 * one covers the date, otherwise the company weekly off (with the shift's
 * working days, as before). `shift` overrides the resolved shift's working days.
 */
export async function isWeekOffFor(companyId: string, employeeId: string, date: Date, weekOffDay: number, shift?: Pick<ShiftType, "workingDays"> | null): Promise<boolean> {
  const day = await resolveDay(companyId, employeeId, date);
  return dayIsWeekOff(day, date, weekOffDay, shift === undefined ? undefined : shift?.workingDays ?? 6);
}

export interface PunchComputation {
  status: "PRESENT" | "LATE" | "HALF_DAY" | "ABSENT" | "HOLIDAY" | "WEEK_OFF";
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
  unpaidMinutes?:number;
  existingLateCountThisMonth: number;
}): Promise<PunchComputation> {
  const { settings, shift } = opts;
  const holiday = await isHoliday(opts.companyId, opts.date, opts.employeeId);
  const weekOff = await isWeekOffFor(opts.companyId, opts.employeeId, opts.date, settings.weekOffDay, shift);

  const win = shift
    ? shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes)
    : { start: 9 * 60, end: 17 * 60 + 30, scheduledMinutes: 8 * 60 + 30 };
  const beforePass = netPunchMinutes(minutesBetween(opts.checkInAt, opts.checkOutAt), win.scheduledMinutes, shift?.breakMinutes ?? 0);
  const workedMinutes = Math.max(0, beforePass - (opts.unpaidMinutes ?? 0));
  // A shift's own grace period overrides the company default for its punches.
  const lateRulesForShift: LateRules = {
    ...settings.lateRules,
    graceMinutes: graceMinutesForShift(shift?.graceMinutes, settings.lateRules.graceMinutes),
  };
  // Work on a week-off or holiday has no shift start to be late for.
  const late = holiday || weekOff
    ? { lateMinutes: 0, isLate: false, isEscalation: false, effectiveLateMinutes: 0 }
    : computeLateArrival(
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
    const dayOffset = (dateOnlyInTimeZone(opts.checkOutAt, settings.timezone).getTime() - opts.date.getTime()) / 86400000;
    const outAdjusted = outMinutes + dayOffset * 1440;
    earlyLeaveMinutes = Math.max(0, win.end - outAdjusted);
  }

  // Caps need prior paid/payable usage, not just the current punch.
  const payableStatuses: OvertimeStatus[] = settings.otRules.requirePreApproval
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
        status: { in: payableStatuses },
      },
      _sum: { actualMinutes: true },
    }),
    db.overtimeLog.aggregate({
      where: {
        employeeId: opts.employeeId,
        companyId: opts.companyId,
        date: { gte: month, lt: opts.date },
        status: { in: payableStatuses },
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
  // Unpaid passes are charged separately; never also mark a half day for those minutes.
  if (shift && beforePass < Math.round(win.scheduledMinutes / 2)) status = "HALF_DAY";
  // Below the company's minimum for a half day the day is ABSENT for HR to
  // review, never a paid half day (a zero-minute day never counts).
  const halfDayMinimum = Math.max(1, minHalfDayMinutes(settings.lateRules));
  // Only a would-be half day is demoted: on a short shift, more than half the shift stays PRESENT/LATE.
  const belowMinimum = status === "HALF_DAY" && !holiday && !weekOff && beforePass < halfDayMinimum;
  if (belowMinimum) status = "ABSENT";
  if (holiday) status = "HOLIDAY";
  else if (weekOff) status = "WEEK_OFF";

  const notes: string[] = [];
  if (belowMinimum) notes.push(`Worked ${beforePass} min, below the ${halfDayMinimum} min minimum for a half day: marked absent for HR review`);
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
    select: { adjustedMinutes: true, appliedGraceMinutes: true, lateMinutes: true, status: true, shiftType: { select: { graceMinutes: true } } },
  });
  const effective = records.map((record) =>
    effectiveLateMinutes(record.lateMinutes - record.adjustedMinutes, record.appliedGraceMinutes ?? graceMinutesForShift(record.shiftType?.graceMinutes, rules.graceMinutes)),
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
  accuracy?: number,
): Promise<{ allowed: boolean; note: string | null; error?: string }> {
  const employee = await db.employee.findFirst({
    where: { id: employeeId, companyId },
    include: { location: true },
  });
  const location = employee?.location;
  if (!location || location.companyId !== companyId || location.geoLat == null || location.geoLng == null) {
    return enforce ? { allowed: false, note: null, error: "No verified site assigned. Contact HR before punching." }
      : { allowed: true, note: "No site coordinates configured" };
  }
  if (lat == null || lng == null) {
    return enforce
      ? { allowed: false, note: null, error: "Location is required to punch at your assigned site" }
      : { allowed: true, note: "Device location was not supplied" };
  }
  if (accuracy !== undefined && accuracy > location.geoFenceRadiusM) {
    return enforce ? {allowed:false,note:null,error:"GPS accuracy is insufficient. Retry or request a correction."}
      : {allowed:true,note:"GPS accuracy exceeds the site radius"};
  }
  const distance = distanceMeters(lat, lng, location.geoLat, location.geoLng);
  if (distance <= location.geoFenceRadiusM) return { allowed: true, note: null };
  const message = `Punched ${distance}m outside the geo-fence of ${location.name}`;
  return enforce ? { allowed: false, note: message, error: message } : { allowed: true, note: message };
}

/** An approved client assignment replaces, never relaxes, company location policy. */
export async function assignedSite(companyId:string,employeeId:string,date:Date){
 return db.siteAssignment.findFirst({where:{employeeId,date,employee:{companyId}},include:{site:{include:{client:{select:{companyId:true,isActive:true}}}},shift:true}});
}
export function checkAssignedSite(assignment:NonNullable<Awaited<ReturnType<typeof assignedSite>>>,companyId:string,coords:{lat?:number;lng?:number;accuracy?:number},closing=false){
 const {site,shift}=assignment;
 const deny=(error:string)=>({allowed:false,error,note:null,distance:null});
 if(site.client.companyId!==companyId||shift.companyId!==companyId||(!closing&&(!site.active||!site.client.isActive)))return deny('Site assignment is unavailable. Contact HR.');
 const {lat,lng,accuracy}=coords;
 if(lat==null||lng==null||accuracy==null||accuracy<=0||accuracy>site.radius)return deny('Accurate GPS required at assigned client site. Retry or submit a correction.');
 const distance=distanceMeters(lat,lng,site.lat,site.lng);
 if(distance>site.radius)return deny(`Outside assigned site (${distance} m). Request HR correction if GPS is inaccurate.`);
 return {allowed:true,note:`Location verified at ${site.name}`,distance,error:undefined};
}
