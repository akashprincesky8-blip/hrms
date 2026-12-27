/**
 * Nypun HRMS rule engines — the heart of the product.
 *
 * OvertimeEngine  — manufacturing-grade overtime computation:
 *   auto-detect OT from punch data, holiday/week-off/night handling,
 *   rounding, minimum block, daily/weekly/monthly caps.
 *
 * LateArrivalEngine — configurable late-arrival policy:
 *   grace period, late marks, auto half-day after N late marks,
 *   per-minute / per-instance deductions, escalation.
 *
 * PayrollEngine — salary computation with India statutory presets
 *   (PF, ESI, PT, TDS) and a fully configurable global mode.
 *
 * All rules are plain data (stored as JSON per company) so any
 * industry can tune the product to its own policies.
 */

import { minutesInTimeZone, weekdayInTimeZone } from "./utils";
import { isDaLike } from "./payroll/codes";
import { taxableGrossOfLines } from "./payroll/taxable";

// ---------- Shared ----------

export type CalcType = "FIXED" | "PERCENT_OF_BASIC";

export interface SalaryComponent {
  code: string;
  name: string;
  type: "EARNING" | "DEDUCTION";
  calcType: CalcType;
  /** FIXED → monthly amount; PERCENT_OF_BASIC → percent of basic */
  value: number;
}

export interface PayrollRules {
  /** Working days used to derive daily/hourly rates (e.g. 26 in India) */
  workingDaysPerMonth: number;
  hoursPerDay: number;
  /** Statutory preset: "IN" applies PF/ESI/PT/TDS, "NONE" is fully global */
  countryPreset: "IN" | "NONE";
  pfWageCeiling: number; // monthly PF wage ceiling (IN: 15000)
  pfEmployeeRate: number; // 12
  esiGrossCeiling: number; // 21000
  esiEmployeeRate: number; // 0.75
  ptAnnualSlabs: { from: number; to: number; monthly: number }[];
  /** New-regime style annual slabs for TDS estimate: [ {upto, rate} ] */
  tdsSlabs: { upto: number; rate: number }[];
  standardDeduction: number;
  /** Section 87A: no tax when taxable income is at or below this (new regime FY 2025-26: 12,00,000) */
  tdsRebateLimit: number;
  /** Health & education cess on income tax, percent (4) */
  tdsCessRate: number;
  /**
   * Company policy (not a statutory figure): total deductions of a month may
   * be at most this percent of the month's wages (Payment of Wages Act s.7(3)
   * convention). Optional deductions (benefit premiums, canteen, fines,
   * advance recovery) beyond it are deferred with a warning; statutory
   * deductions are never deferred. Default 50 (DEFAULT_MAX_DEDUCTION_PERCENT).
   */
  maxDeductionPercent?: number;
}

/** Default of PayrollRules.maxDeductionPercent. */
export const DEFAULT_MAX_DEDUCTION_PERCENT = 50;

/** The company's deduction limit in percent of wages (policy, default 50). */
export function maxDeductionPercent(rules: Pick<PayrollRules, "maxDeductionPercent">): number {
  const value = rules.maxDeductionPercent;
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100 ? value : DEFAULT_MAX_DEDUCTION_PERCENT;
}

export interface OvertimeRules {
  enabled: boolean;
  /** OT below this many minutes is discarded */
  minMinutesPerBlock: number;
  /** OT minutes are rounded to the nearest N */
  roundingMinutes: number;
  weekdayMultiplier: number;
  weekOffMultiplier: number;
  holidayMultiplier: number;
  /** Extra multiplier added for night shifts (e.g. 0.1) */
  nightShiftExtra: number;
  /** Smallest extra-time block an employee may ask HR to approve. */
  minimumMinutes: number;
  /** Max paid OT hours per day / week / month */
  dailyCapHours: number;
  weeklyCapHours: number;
  monthlyCapHours: number;
  /** If true, OT pay needs explicit approval before payroll */
  requirePreApproval: boolean;
  /** Auto-create OT drafts from attendance punch data */
  autoDetectFromAttendance: boolean;
}

export interface LateRules {
  graceMinutes: number;
  /** After this many late marks in a month, one day becomes half-day LOP */
  lateMarksBeforeHalfDay: number;
  deductionType: "NONE" | "PER_MINUTE" | "LATE_MARK" | "HALF_DAY";
  /** PER_MINUTE → amount per late minute; LATE_MARK → flat amount per late mark */
  perMinuteAmount: number;
  lateMarkAmount: number;
  /** Late-mark count that triggers an HR notification */
  escalationAfterCount: number;
  allowRegularization: boolean;
  /**
   * A shift day with fewer worked minutes than this is ABSENT (flagged for HR
   * review), never a paid HALF_DAY. Company policy; 0 means no minimum (a
   * zero-minute day is still never a half day). Optional for stored rules
   * saved before the setting existed (the default then applies).
   */
  minHalfDayMinutes?: number;
}

export const DEFAULT_OT_RULES: OvertimeRules = {
  enabled: true,
  minMinutesPerBlock: 30,
  roundingMinutes: 15,
  // Factories Act 1948 s.59: overtime at twice the ordinary rate of wages.
  weekdayMultiplier: 2,
  weekOffMultiplier: 2,
  holidayMultiplier: 2,
  nightShiftExtra: 0.1,
  minimumMinutes: 15,
  dailyCapHours: 4,
  weeklyCapHours: 14,
  monthlyCapHours: 50,
  requirePreApproval: false,
  autoDetectFromAttendance: true,
};

export const DEFAULT_LATE_RULES: LateRules = {
  graceMinutes: 10,
  lateMarksBeforeHalfDay: 3,
  deductionType: "NONE",
  perMinuteAmount: 0,
  lateMarkAmount: 100,
  escalationAfterCount: 5,
  allowRegularization: true,
  // Product default (editable in Settings → Rule engines), not a statutory figure.
  minHalfDayMinutes: 120,
};

/**
 * Leave balances are stored to 2 decimals (Decimal(6,2)), so comp-off is
 * credited to the nearest hundredth of a day: an 8-hour day's 60 minutes is
 * 0.13 day (0.125 exactly), never floored to a tenth (which lost 12 minutes).
 */
export const COMP_OFF_STEPS_PER_DAY = 100;

/** Comp-off minutes (times the comp-off rate) as leave days, to the nearest hundredth of a day. */
export function compOffMinutesToDays(minutes: number, rate: number, hoursPerDay: number) {
  const dayMinutes = Math.max(1, hoursPerDay) * 60;
  return Math.round(((minutes * rate) / dayMinutes) * COMP_OFF_STEPS_PER_DAY) / COMP_OFF_STEPS_PER_DAY;
}

/** Minimum worked minutes for a half day (see LateRules.minHalfDayMinutes). */
export function minHalfDayMinutes(rules: Pick<LateRules, "minHalfDayMinutes">): number {
  const value = rules.minHalfDayMinutes;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : DEFAULT_LATE_RULES.minHalfDayMinutes!;
}

export const DEFAULT_PAYROLL_RULES: PayrollRules = {
  workingDaysPerMonth: 26,
  hoursPerDay: 8,
  countryPreset: "IN",
  pfWageCeiling: 15000,
  pfEmployeeRate: 12,
  esiGrossCeiling: 21000,
  esiEmployeeRate: 0.75,
  ptAnnualSlabs: [
    { from: 0, to: 12000, monthly: 0 },
    { from: 12000, to: 15000, monthly: 150 },
    { from: 15000, to: 999999, monthly: 200 },
  ],
  // New tax regime, FY 2025-26 onwards (Finance Act 2025).
  tdsSlabs: [
    { upto: 400000, rate: 0 },
    { upto: 800000, rate: 5 },
    { upto: 1200000, rate: 10 },
    { upto: 1600000, rate: 15 },
    { upto: 2000000, rate: 20 },
    { upto: 2400000, rate: 25 },
    { upto: Number.MAX_SAFE_INTEGER, rate: 30 },
  ],
  standardDeduction: 75000,
  tdsRebateLimit: 1200000,
  tdsCessRate: 4,
};

/** Slabs shipped before the FY 2025-26 schedule (stopped at 15%, no rebate/cess). */
const LEGACY_TDS_SLABS = [
  { upto: 400000, rate: 0 },
  { upto: 800000, rate: 5 },
  { upto: 1200000, rate: 10 },
  { upto: Number.MAX_SAFE_INTEGER, rate: 15 },
];

/**
 * Stored company rules saved with the old built-in TDS schedule are moved to
 * the current one; a schedule a company deliberately customised is kept.
 */
export function upgradePayrollRules(rules: PayrollRules): PayrollRules {
  const slabs = rules.tdsSlabs ?? [];
  const legacy =
    slabs.length === LEGACY_TDS_SLABS.length &&
    slabs.every((s, i) => s.upto === LEGACY_TDS_SLABS[i].upto && s.rate === LEGACY_TDS_SLABS[i].rate);
  return {
    ...rules,
    tdsSlabs: legacy ? DEFAULT_PAYROLL_RULES.tdsSlabs : slabs,
    tdsRebateLimit: rules.tdsRebateLimit ?? DEFAULT_PAYROLL_RULES.tdsRebateLimit,
    tdsCessRate: rules.tdsCessRate ?? DEFAULT_PAYROLL_RULES.tdsCessRate,
  };
}

/**
 * Annual income tax under slab rates with the Section 87A rebate (including
 * marginal relief just above the rebate limit) and health & education cess.
 * Surcharge (income above 50 lakh) is not modelled.
 */
export function annualIncomeTax(
  taxableIncome: number,
  rules: Pick<PayrollRules, "tdsSlabs" | "tdsRebateLimit" | "tdsCessRate">,
): number {
  const income = Math.max(0, taxableIncome);
  let tax = 0;
  let last = 0;
  for (const slab of rules.tdsSlabs) {
    const span = Math.max(0, Math.min(income, slab.upto) - last);
    tax += (span * slab.rate) / 100;
    last = slab.upto;
    if (income <= slab.upto) break;
  }
  const limit = rules.tdsRebateLimit ?? 0;
  if (limit > 0) {
    if (income <= limit) tax = 0;
    // Marginal relief: tax may not exceed the income above the rebate limit.
    else tax = Math.min(tax, income - limit);
  }
  return round2(tax * (1 + (rules.tdsCessRate ?? 0) / 100));
}

// ---------- Time helpers ----------

/** Parse "HH:MM" → minutes since midnight */
export function parseHHMM(hhmm: string): number {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(hhmm)) {
    throw new RangeError(`Invalid HH:MM time: ${hhmm}`);
  }
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

export function minutesSinceMidnight(d: Date, timeZone?: string): number {
  return minutesInTimeZone(d, timeZone);
}

/** Resolve shift start/end into minutes; handles overnight shifts. */
export function shiftWindow(startTime: string, endTime: string, breakMinutes = 0) {
  const start = parseHHMM(startTime);
  let end = parseHHMM(endTime);
  if (end <= start) end += 24 * 60; // overnight shift (e.g. 22:00 → 06:00)
  return { start, end, scheduledMinutes: Math.max(0, end - start - breakMinutes) };
}

/** A shift crossing midnight belongs to its start date, not the punch date. */
export function inOvernightTail(shift: {startTime: string; endTime: string} | null, minute: number) {
  if (!shift) return false;
  const window = shiftWindow(shift.startTime, shift.endTime);
  return minute < window.end - 1440;
}

/** Apply the scheduled unpaid break only to a completed window. Short
 * punches cannot establish when a break was actually taken. */
export function netPunchMinutes(elapsed: number, scheduled: number, unpaid: number) {
  return Math.max(0, elapsed - Math.min(unpaid, Math.max(0, elapsed - scheduled)));
}

export function roundTo(n: number, step: number): number {
  if (step <= 0) return Math.round(n);
  return Math.round(n / step) * step;
}

export function isWeekOff(date: Date, weekOffDay: number, timeZone?: string): boolean {
  return weekdayInTimeZone(date, timeZone) === weekOffDay;
}

// ---------- Overtime Engine ----------

export interface OtComputation {
  /** Raw OT minutes detected beyond the shift */
  rawOtMinutes: number;
  /** After rounding + minimum block, before caps */
  otMinutes: number;
  /** After caps */
  cappedOtMinutes: number;
  otType: "WEEKDAY" | "WEEK_OFF" | "HOLIDAY" | "NIGHT";
  multiplier: number;
  /** true when OT crosses a cap and needs review */
  capped: boolean;
}

interface OtInput {
  shiftStart: number; // minutes since midnight
  scheduledMinutes: number;
  workedMinutes: number;
  checkInDate: Date;
  isHoliday: boolean;
  isWeekOff: boolean;
  isNightShift: boolean;
  rules: OvertimeRules;
  /** already-approved OT minutes this week / month (for caps) */
  otMinutesUsedWeek?: number;
  otMinutesUsedMonth?: number;
}

export function computeOvertime(input: OtInput): OtComputation {
  const r = input.rules;
  const empty = { rawOtMinutes: 0, otMinutes: 0, cappedOtMinutes: 0, otType: "WEEKDAY" as const, multiplier: 0, capped: false };
  const threshold = input.isHoliday || input.isWeekOff ? 0 : input.scheduledMinutes;
  if (!r.enabled || input.workedMinutes <= threshold) return empty;

  const raw = input.workedMinutes - threshold;
  const ot = roundTo(raw, r.roundingMinutes);
  if (ot < r.minMinutesPerBlock) return { ...empty, rawOtMinutes: raw };

  // Determine OT category & multiplier
  let otType: OtComputation["otType"] = "WEEKDAY";
  let multiplier = r.weekdayMultiplier;
  if (input.isHoliday) {
    otType = "HOLIDAY";
    multiplier = r.holidayMultiplier;
  } else if (input.isWeekOff) {
    otType = "WEEK_OFF";
    multiplier = r.weekOffMultiplier;
  } else if (input.isNightShift) {
    otType = "NIGHT";
    multiplier = r.weekdayMultiplier;
  }
  // The night premium applies on top of whichever day rate is in force.
  if (input.isNightShift) multiplier += r.nightShiftExtra;

  // Apply caps (daily → weekly → monthly)
  const dailyCap = r.dailyCapHours * 60;
  let capped = false;
  let cappedOt = Math.min(ot, dailyCap);
  if (cappedOt < ot) capped = true;

  const weeklyRemaining = Math.max(0, r.weeklyCapHours * 60 - (input.otMinutesUsedWeek ?? 0));
  if (cappedOt > weeklyRemaining) {
    cappedOt = Math.max(0, weeklyRemaining);
    capped = true;
  }
  const monthlyRemaining = Math.max(0, r.monthlyCapHours * 60 - (input.otMinutesUsedMonth ?? 0));
  if (cappedOt > monthlyRemaining) {
    cappedOt = Math.max(0, monthlyRemaining);
    capped = true;
  }

  return { rawOtMinutes: raw, otMinutes: ot, cappedOtMinutes: cappedOt, otType, multiplier, capped };
}

// ---------- Late Arrival Engine ----------

export interface LateComputation {
  lateMinutes: number;
  /** minutes beyond grace */
  effectiveLateMinutes: number;
  isLate: boolean;
  isEscalation: boolean;
}

/**
 * Grace minutes that apply to a punch: a shift's own grace (when the punch
 * is tied to a shift with one configured) overrides the company default.
 */
export function graceMinutesForShift(shiftGraceMinutes: number | null | undefined, fallback: number): number {
  return shiftGraceMinutes ?? fallback;
}

/** Effective (post-grace) late minutes for a stored raw late value. */
export function effectiveLateMinutes(lateMinutes: number, graceMinutes: number): number {
  return Math.max(0, lateMinutes - graceMinutes);
}

export function computeLateArrival(
  shiftStart: number,
  checkIn: Date,
  rules: LateRules,
  monthLateCountSoFar: number,
  timeZone?: string,
  /** Shift window end in minutes (may exceed 1440 for overnight shifts). */
  shiftEnd?: number
): LateComputation {
  const inMinutes = minutesSinceMidnight(checkIn, timeZone);
  // Overnight shifts: a check-in after midnight (e.g. 00:30 for a 22:00
  // start) belongs to the previous evening's window, so unwrap it past
  // midnight. Early-evening arrivals before the start stay unadjusted.
  const adjusted =
    shiftEnd !== undefined && shiftEnd > 24 * 60 && inMinutes < shiftEnd - 24 * 60
      ? inMinutes + 24 * 60
      : inMinutes;
  const rawLate = Math.max(0, adjusted - shiftStart);
  const effective = Math.max(0, rawLate - rules.graceMinutes);
  const isLate = effective > 0;
  return {
    lateMinutes: rawLate,
    effectiveLateMinutes: effective,
    isLate,
    isEscalation: isLate && monthLateCountSoFar + 1 >= rules.escalationAfterCount,
  };
}

/** Monthly late-mark aggregation → half-day LOP trigger + deduction amount */
export interface LateMonthlyResult {
  lateMarks: number;
  totalLateMinutes: number;
  halfDayTriggered: boolean;
  /** Half-days deducted: one for every `lateMarksBeforeHalfDay` marks (9 marks / 3 = 3). */
  halfDays: number;
  escalation: boolean;
  deductionAmount: number;
}

export function aggregateLateMonth(
  effectiveLateMinutesList: number[],
  rules: LateRules,
  halfDayDailyRate: number
): LateMonthlyResult {
  const marks = effectiveLateMinutesList.filter((m) => m > 0).length;
  const total = effectiveLateMinutesList.reduce((a, b) => a + b, 0);
  const halfDays = rules.lateMarksBeforeHalfDay > 0 ? Math.floor(marks / rules.lateMarksBeforeHalfDay) : 0;
  const halfDayTriggered = halfDays > 0;

  let deduction = 0;
  if (rules.deductionType === "PER_MINUTE") deduction = total * rules.perMinuteAmount;
  else if (rules.deductionType === "LATE_MARK") deduction = marks * rules.lateMarkAmount;
  else if (rules.deductionType === "HALF_DAY") deduction = (halfDays * halfDayDailyRate) / 2;

  return {
    lateMarks: marks,
    totalLateMinutes: total,
    halfDayTriggered,
    halfDays,
    escalation: marks >= rules.escalationAfterCount,
    deductionAmount: Math.round(deduction),
  };
}

// ---------- Payroll Engine ----------

export interface PayrollInput {
  basic: number;
  /** e.g. gross monthly baseline (basic + fixed allowances) */
  gross: number;
  components: SalaryComponent[];
  presentDays: number;
  paidLeaveDays: number;
  lopDays: number;
  /**
   * Unpaid share of the month (unpaid days / expected working days). When
   * given, loss of pay is costed as this share of gross directly instead of
   * from the rounded `lopDays` (which is still reported on the payslip).
   */
  lopFraction?: number;
  /** total approved OT minutes for the month */
  otMinutes: number;
  otMultiplier: number;
  /** Optional per-rate buckets; avoids averaging multipliers across unequal OT durations. */
  otBuckets?: { minutes: number; multiplier: number }[];
  lateDeduction: number;
  rules: PayrollRules;
  /**
   * Statutory terms resolved from published StatutoryRule rows (India). Each
   * component given here replaces the matching PayrollRules values; a missing
   * component keeps the PayrollRules behaviour. Optional: callers that omit it
   * get exactly the previous calculation.
   */
  statutory?: StatutoryInput;
  /**
   * Taxable earnings that are not wages for PF/ESI/PT/LWF (e.g. leave
   * encashment). Paid in full; not prorated by LOP.
   */
  nonWageEarnings?: { code: string; name: string; amount: number }[];
  /**
   * Monthly TDS from the income-tax engine. Returning null keeps the built-in
   * annualised estimate.
   */
  tds?: (ctx: TdsContext) => { amount: number; source: string } | null;
}

/** Where a statutory value came from: "rule:<id> v<version>", "policy:<id>" or "company settings". */
export type StatutorySource = string;

export interface StatutoryInput {
  /** Source label for components still taken from PayrollRules. */
  baseSource: StatutorySource;
  pf?: { employeeRate: number; employerRate: number; epsRate: number; edliRate: number; adminChargesRate: number; wageCeiling: number; ceilingApplies: boolean; source: StatutorySource };
  /** `continuing`: covered earlier in the same contribution period, so covered whatever this month's wage. */
  esi?: { employeeRate: number; employerRate: number; grossCeiling: number; continuing: boolean; source: StatutorySource };
  /** Without a published ESI rule: covered earlier in the contribution period (settings/policy rates). */
  esiContinuing?: boolean;
  /** Slabs already narrowed to the employee's gender and this month's amounts. */
  pt?: { slabs: { from: number; to: number | null; amount: number }[]; source: StatutorySource };
  /**
   * No PT this month (the plant's state has no published PT rule, or the
   * employee is PT-exempt); `source` is recorded as the PT rate source.
   */
  ptOff?: { source: StatutorySource };
  /**
   * Employee PF membership (Employee.pfApplicable / epsEligible /
   * higherPensionOpted, age 58). Omitted = member with EPS on wages up to the
   * ceiling, as before. `eps`: STANDARD = EPS on wages up to the ceiling,
   * NONE = no EPS (the whole employer share goes to EPF), HIGHER = EPS on
   * the contribution wages above the ceiling (only when the PF rule allows it).
   */
  pfMember?: { pf: boolean; eps: "STANDARD" | "NONE" | "HIGHER" };
  /** A published LWF rule for the state; `due` = this month is a deduction month. Replaces any LWF component. */
  lwf?: { employeeAmount: number; employerAmount: number; wageCeiling: number | null; due: boolean; source: StatutorySource };
}

export interface TdsContext {
  /**
   * This month's taxable earnings (wages + non-wage earnings) less
   * NON_TAXABLE_LINES: loss of pay and the late-arrival and gate-pass deductions.
   */
  taxableGross: number;
  /** Of which non-wage (one-off) earnings. */
  nonWageGross: number;
  pfEmployee: number;
  professionalTax: number;
}

/** Statutory wages and contributions of one payslip (componentsJson.statutory). */
export interface StatutorySummary {
  pfGrossWages: number;
  pfWages: number;
  epsWages: number;
  edliWages: number;
  pfEmployee: number;
  pfEmployerShare: number | null;
  eps: number | null;
  edli: number | null;
  adminCharges: number | null;
  esiCovered: boolean;
  esiWages: number;
  esiEmployee: number;
  esiEmployer: number | null;
  ptGross: number;
  pt: number;
  lwfWages: number;
  lwfEmployee: number;
  lwfEmployer: number;
  tds: number;
  rateSource: { pf: StatutorySource; esi: StatutorySource; pt: StatutorySource; lwf: StatutorySource; tds: StatutorySource };
}

/**
 * Monthly PT under rule slabs: the first slab starts at 0 and includes it,
 * later ones start above `from`; `to` is inclusive (null = no limit). Same
 * semantics as professionalTax() in statutory-rules.ts.
 */
export function ptFromSlabs(slabs: { from: number; to: number | null; amount: number }[], monthlyGross: number): number {
  const slab = slabs.find((s) => (s.from === 0 ? monthlyGross >= 0 : monthlyGross > s.from) && (s.to === null || monthlyGross <= s.to));
  return slab?.amount ?? 0;
}

export interface PayslipLine {
  code: string;
  name: string;
  type: "EARNING" | "DEDUCTION";
  amount: number;
}

export interface PayrollResult {
  lines: PayslipLine[];
  grossEarnings: number;
  totalDeductions: number;
  netPay: number;
  otPay: number;
  lopDays: number;
  workedDays: number;
  paidDays: number;
  /** Present only when the caller passed `statutory`. */
  statutory?: StatutorySummary;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Whole rupees, half away from zero (EPFO ECR and payslip PF amounts carry no paise). */
export const rupees = (n: number) => Math.sign(n) * Math.round(Math.abs(n));
/**
 * ESI contribution share: rounded up to the next rupee, as ESIC does (after
 * rounding to paise, so floating-point noise never adds a rupee). Same as the
 * ESI return builder in statutory-files.ts.
 */
export const esiShare = (n: number) => Math.ceil(round2(n));

/** Monthly PF wage base: basic plus the dearness-allowance earnings (codes DA and VDA, DA_LIKE_CODES). */
export function pfWages(basic: number, components: SalaryComponent[]): number {
  const da = components
    .filter((c) => c.type === "EARNING" && isDaLike(c.code.trim()))
    .reduce((sum, c) => sum + (c.calcType === "FIXED" ? c.value : (basic * c.value) / 100), 0);
  return basic + da;
}

/** Whether a calendar date belongs to the payroll working-day denominator. */
export function isPayrollWorkingDay(date: Date, weekOffDay: number, workingDays: number, paidHoliday: boolean): boolean {
  // Consecutive weekly rest days ending on the configured off day.
  const daysBeforeOff = (weekOffDay - date.getUTCDay() + 7) % 7;
  return !paidHoliday && daysBeforeOff >= 7 - workingDays;
}

/** Portion of an approved paid half-day that does not overlap worked time. */
export function paidHalfDayFraction(status?: string, workedMinutes = 0): number {
  if (status && ["PRESENT", "LATE", "HOLIDAY"].includes(status)) return 0;
  // A worked half-day occupies the other half; a leave-only half-day has
  // no attendance time but is still entitled to half a day of paid leave.
  if (status === "HALF_DAY" && workedMinutes > 0) return 0.5;
  return 0.5;
}

export function computePayroll(input: PayrollInput): PayrollResult {
  const r = input.rules;
  const perDay = input.gross / r.workingDaysPerMonth;
  const lopFraction = input.lopFraction !== undefined && Number.isFinite(input.lopFraction) ? Math.min(1, Math.max(0, input.lopFraction)) : null;

  // 1. Loss of pay: one gross-rate deduction (earnings are not also prorated),
  // from the unpaid share of the month when known (no rounding of days first).
  const lopAmount = round2(lopFraction !== null ? lopFraction * input.gross : input.lopDays * perDay);

  // 2. Overtime pay — paid on top, at the applied multiplier
  // Ordinary rate of wages = gross/workingDays/hours (excludes OT itself, per standard practice)
  const otHourlyRate = input.gross / r.workingDaysPerMonth / r.hoursPerDay;
  const otPay = round2(
    input.otBuckets?.length
      ? input.otBuckets.reduce((sum, bucket) => sum + (bucket.minutes / 60) * otHourlyRate * bucket.multiplier, 0)
      : (input.otMinutes / 60) * otHourlyRate * input.otMultiplier
  );

  // 3. Earnings from salary structure
  const lines: PayslipLine[] = [];
  let grossEarnings = 0;
  const totalDays = r.workingDaysPerMonth;
  // Earnings remain at their full monthly value; LOP is represented exactly once
  // as a deduction line below so payslips remain auditable.
  if (!input.components.some((component) => component.type === "EARNING" && component.code === "BASIC")) {
    lines.push({ code: "BASIC", name: "Basic Salary", type: "EARNING", amount: round2(input.basic) });
    grossEarnings += round2(input.basic);
  }

  for (const c of input.components) {
    if (c.type !== "EARNING") continue;
    const full = c.calcType === "FIXED" ? c.value : (input.basic * c.value) / 100;
    const amount = round2(full);
    lines.push({ code: c.code, name: c.name, type: "EARNING", amount });
    grossEarnings += amount;
  }
  if (otPay > 0) {
    lines.push({ code: "OT_PAY", name: "Overtime Pay", type: "EARNING", amount: otPay });
    grossEarnings += otPay;
  }
  // Non-wage earnings (leave encashment): taxable, outside statutory wages.
  let nonWageGross = 0;
  for (const extra of input.nonWageEarnings ?? []) {
    const amount = round2(extra.amount);
    if (amount <= 0) continue;
    lines.push({ code: extra.code, name: extra.name, type: "EARNING", amount });
    grossEarnings += amount;
    nonWageGross += amount;
  }
  nonWageGross = round2(nonWageGross);

  // 5. Other configured deductions (advance, loan, gate pass, etc.) and
  // 6. the late-arrival and loss-of-pay deductions. Worked out before the
  // statutory deductions because taxable salary for TDS leaves some of them
  // out (NON_TAXABLE_LINES); they are listed after the statutory lines.
  const otherDeductions: PayslipLine[] = [];
  for (const c of input.components) {
    if (c.type !== "DEDUCTION") continue;
    // A published LWF rule replaces the compensation schedule's LWF line.
    if (input.statutory?.lwf && r.countryPreset === "IN" && c.code === "LWF") continue;
    const full = c.calcType === "FIXED" ? c.value : (input.basic * c.value) / 100;
    const amount = round2(full);
    if (amount > 0) otherDeductions.push({ code: c.code, name: c.name, type: "DEDUCTION", amount });
  }
  if (input.lateDeduction > 0) {
    otherDeductions.push({ code: "LATE", name: "Late Arrival Deduction", type: "DEDUCTION", amount: input.lateDeduction });
  }
  if (lopAmount > 0) {
    otherDeductions.push({ code: "LOP", name: "Loss of Pay", type: "DEDUCTION", amount: lopAmount });
  }

  // 4. Statutory deductions (country preset)
  const deductions: PayslipLine[] = [];
  const earnedFraction = lopFraction !== null ? 1 - lopFraction : totalDays > 0 ? Math.max(0, totalDays - input.lopDays) / totalDays : 1;
  // Wages for ESI/PT/LWF: earned gross after LOP, without non-wage earnings.
  const statutoryGross = Math.max(0, (nonWageGross ? grossEarnings - nonWageGross : grossEarnings) - lopAmount);
  const s = input.statutory;
  let summary: StatutorySummary | undefined;
  if (r.countryPreset === "IN") {
    // PF wages = basic + dearness allowance (EPF Act s.2(b)); DA is the
    // salary components coded DA or VDA. Contributions are whole rupees on
    // wages rounded to whole rupees, exactly as the ECR file reports them.
    const member = s?.pfMember ?? { pf: true, eps: "STANDARD" as const };
    const pfGross = pfWages(input.basic, input.components) * earnedFraction;
    const pfCeiling = s?.pf ? s.pf.wageCeiling : r.pfWageCeiling;
    const pfWage = !member.pf ? 0 : s?.pf && !s.pf.ceilingApplies ? pfGross : Math.min(pfGross, pfCeiling);
    const pf = member.pf ? rupees((rupees(pfWage) * (s?.pf ? s.pf.employeeRate : r.pfEmployeeRate)) / 100) : 0;
    if (pf > 0) deductions.push({ code: "PF", name: "Provident Fund (Employee)", type: "DEDUCTION", amount: pf });
    // Employer side (from a published rule only): EPS and EDLI are on wages
    // up to the ceiling (EPS on the contribution wages for a higher-pension
    // member, none for a member outside EPS); the rest of the employer share
    // goes to EPF. EPS = EPS wages x EPS rate and the employer total =
    // EPF wages x employer rate, each in whole rupees (as in the ECR).
    const cappedPf = member.pf ? Math.min(pfGross, pfCeiling) : 0;
    const epsBase = member.eps === "NONE" ? 0 : member.eps === "HIGHER" ? pfWage : Math.min(cappedPf, pfWage);
    let pfEmployerShare: number | null = null, eps: number | null = null, edli: number | null = null, adminCharges: number | null = null;
    if (s?.pf) {
      const employerTotal = rupees((rupees(pfWage) * s.pf.employerRate) / 100);
      eps = Math.min(employerTotal, rupees((rupees(epsBase) * s.pf.epsRate) / 100));
      pfEmployerShare = employerTotal - eps;
      edli = round2((cappedPf * s.pf.edliRate) / 100);
      adminCharges = round2((pfWage * s.pf.adminChargesRate) / 100);
    }

    // ESI coverage is decided on the contracted monthly gross without
    // overtime (not on wages after loss of pay); once covered, the
    // contribution is on all wages paid including OT. An employee covered
    // earlier in the contribution period stays covered (published rule or
    // settings/policy rates alike). Shares are rounded up to the rupee.
    const esiContinuing = s?.esi ? s.esi.continuing : (s?.esiContinuing ?? false);
    const esiCovered = esiContinuing || input.gross <= (s?.esi ? s.esi.grossCeiling : r.esiGrossCeiling);
    let esi = 0;
    if (esiCovered) {
      esi = esiShare((statutoryGross * (s?.esi ? s.esi.employeeRate : r.esiEmployeeRate)) / 100);
      if (esi > 0) deductions.push({ code: "ESI", name: "ESI (Employee)", type: "DEDUCTION", amount: esi });
    }
    const esiEmployer = s?.esi && esiCovered ? esiShare((statutoryGross * s.esi.employerRate) / 100) : null;

    const monthlyGrossForPT = statutoryGross;
    let pt = 0;
    if (s?.ptOff) pt = 0;
    else if (s?.pt) pt = round2(ptFromSlabs(s.pt.slabs, monthlyGrossForPT));
    else {
      const ptSlab = r.ptAnnualSlabs.find((slab) => monthlyGrossForPT > slab.from && monthlyGrossForPT <= slab.to);
      pt = ptSlab && ptSlab.monthly > 0 ? ptSlab.monthly : 0;
    }
    if (pt > 0) deductions.push({ code: "PT", name: "Professional Tax", type: "DEDUCTION", amount: pt });

    // LWF from a published rule: only in a deduction month and within the wage ceiling.
    let lwfEmployee = 0, lwfEmployer = 0;
    if (s?.lwf?.due && (s.lwf.wageCeiling === null || statutoryGross <= s.lwf.wageCeiling)) {
      lwfEmployee = round2(s.lwf.employeeAmount);
      lwfEmployer = round2(s.lwf.employerAmount);
      if (lwfEmployee > 0) deductions.push({ code: "LWF", name: "Labour Welfare Fund", type: "DEDUCTION", amount: lwfEmployee });
    }

    // TDS: the income-tax engine when it answers, else the built-in estimate
    // (annualise this month's taxable wages, add one-off earnings once, apply
    // slabs, rebate and cess, take 1/12). Both use the same taxable salary:
    // gross earnings less NON_TAXABLE_LINES (loss of pay, late-arrival and
    // gate-pass deductions), as payslipTaxableGross reads the stored slip.
    const taxableGross = round2(taxableGrossOfLines(grossEarnings, [...lines, ...otherDeductions]));
    const taxableWages = Math.max(0, taxableGross - nonWageGross);
    const external = input.tds?.({ taxableGross, nonWageGross, pfEmployee: pf, professionalTax: pt }) ?? null;
    const tds = external
      ? round2(Math.max(0, external.amount))
      : round2(annualIncomeTax(taxableWages * 12 + nonWageGross - r.standardDeduction, upgradePayrollRules(r)) / 12);
    if (tds > 0) deductions.push({ code: "TDS", name: "Income Tax (TDS)", type: "DEDUCTION", amount: tds });

    if (s) {
      summary = {
        pfGrossWages: round2(pfGross), pfWages: round2(pfWage), epsWages: round2(epsBase), edliWages: round2(cappedPf),
        pfEmployee: pf, pfEmployerShare, eps, edli, adminCharges,
        esiCovered, esiWages: esiCovered ? round2(statutoryGross) : 0, esiEmployee: esi, esiEmployer,
        ptGross: round2(monthlyGrossForPT), pt,
        lwfWages: round2(statutoryGross), lwfEmployee, lwfEmployer, tds,
        rateSource: {
          pf: s.pf?.source ?? s.baseSource, esi: s.esi?.source ?? s.baseSource, pt: s.ptOff?.source ?? s.pt?.source ?? s.baseSource,
          lwf: s.lwf?.source ?? s.baseSource, tds: external?.source ?? s.baseSource,
        },
      };
    }
  }

  // 5 and 6 (worked out above, listed after the statutory lines).
  deductions.push(...otherDeductions);

  const totalDeductions = round2(deductions.reduce((a, d) => a + d.amount, 0));
  // Net pay is floored at zero: deductions can never create a negative
  // payslip (the excess is simply not recovered this month).
  const netPay = Math.max(0, round2(grossEarnings - totalDeductions));

  return {
    lines: [...lines, ...deductions],
    grossEarnings: round2(grossEarnings),
    totalDeductions,
    netPay,
    otPay,
    lopDays: input.lopDays,
    workedDays: round2(input.presentDays),
    // Paid days are the days actually paid for: present (incl. half-day
    // fractions) plus paid leave. LOP normalization to the payroll
    // denominator is the caller's job and is reported separately.
    paidDays: round2(Math.max(0, input.presentDays + input.paidLeaveDays)),
    ...(summary ? { statutory: summary } : {}),
  };
}
