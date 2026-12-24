/**
 * Effective-dated statutory rule master (PF, ESI, PT, LWF, minimum wages,
 * bonus, gratuity, overtime, income-tax TDS).
 *
 * Every value here is typed in by a person from the government notification
 * cited in `sourceRef`. This module ships no legal rates and never fetches
 * anything: it only validates the shape of what was entered, picks the one
 * published rule in force on a date, and plans the date changes a publish or
 * retirement makes. Published rows are immutable in the database (see the
 * foundation migration); corrections are new versions.
 *
 * Dates are calendar dates stored at UTC midnight, like every other date-only
 * column in this codebase.
 */
import { z } from "zod";
import type { Prisma, StatutoryRule } from "@prisma/client";
import { ApiError } from "./errors";
import { lockKey, periodLockKey } from "./db-lock";
import { dateOnlySchema } from "./validation";
import { addCalendarDays, parseDateOnly } from "./utils";

// ---------- Kinds ----------

export const RULE_KINDS = ["PF", "ESI", "PT", "LWF", "MIN_WAGE", "BONUS", "GRATUITY", "OT", "TDS"] as const;
export type RuleKind = (typeof RULE_KINDS)[number];
export const RULE_STATUSES = ["DRAFT", "REVIEWED", "PUBLISHED", "RETIRED"] as const;
export type RuleStatusValue = (typeof RULE_STATUSES)[number];

/** Whether a kind is central only ("none"), state-wise ("required") or either ("optional"). */
export type StateMode = "none" | "required" | "optional";

// ---------- Payload building blocks ----------

const rate = z.number({ error: "Enter a percentage" }).min(0, "Cannot be negative").max(100, "Cannot exceed 100%").multipleOf(0.0001, "Use at most 4 decimal places");
const money = z.number({ error: "Enter an amount" }).min(0, "Cannot be negative").max(1_000_000_000, "Amount is too large").multipleOf(0.01, "Use at most 2 decimal places");
const positiveMoney = money.positive("Must be more than zero");
const calendarMonth = z.number({ error: "Choose a month" }).int().min(1, "Month must be 1–12").max(12, "Month must be 1–12");
const text = (max: number) => z.string({ error: "Required" }).trim().min(1, "Required").max(max, `At most ${max} characters`);

export const GENDERS = ["ALL", "MALE", "FEMALE", "OTHER"] as const;
export const LWF_FREQUENCIES = ["MONTHLY", "HALF_YEARLY", "YEARLY"] as const;
export const SKILL_CATEGORIES = ["UNSKILLED", "SEMI_SKILLED", "SKILLED", "HIGHLY_SKILLED", "CLERICAL"] as const;
export const TAX_REGIMES = ["OLD", "NEW"] as const;
export type TaxRegimeValue = (typeof TAX_REGIMES)[number];
/**
 * Sections an employee can declare against. A section counts only when the
 * published TDS rule of the regime lists it (with its limit, or no limit).
 * HRA and LTA are salary exemptions (section 10), 24B is the home-loan
 * interest loss under house property; the rest are Chapter VI-A deductions.
 */
export const TAX_SECTIONS = ["80C", "80CCD1B", "80CCD2", "80D", "80DD", "80DDB", "80E", "80EEA", "80G", "80GG", "80TTA", "80TTB", "80U", "24B", "HRA", "LTA"] as const;
export type TaxSection = (typeof TAX_SECTIONS)[number];
export const TAX_SECTION_LABELS: Record<TaxSection, string> = {
  "80C": "80C (PPF, life insurance, ELSS, tuition fees, home-loan principal…; the employee PF deducted by payroll is added automatically)",
  "80CCD1B": "80CCD(1B) additional own NPS contribution",
  "80CCD2": "80CCD(2) employer NPS contribution",
  "80D": "80D health insurance premium",
  "80DD": "80DD maintenance of a dependant with disability",
  "80DDB": "80DDB treatment of specified diseases",
  "80E": "80E interest on education loan",
  "80EEA": "80EEA interest on affordable-housing loan",
  "80G": "80G donations",
  "80GG": "80GG rent paid (no HRA received)",
  "80TTA": "80TTA savings-account interest",
  "80TTB": "80TTB deposit interest (senior citizens)",
  "80U": "80U person with disability",
  "24B": "24(b) interest on home loan (self-occupied)",
  HRA: "HRA exemption u/s 10(13A)",
  LTA: "Leave travel concession u/s 10(5)",
};

// ---------- Payload schemas ----------

export const pfPayload = z.strictObject({
  employeeRate: rate,
  employerRate: rate,
  epsRate: rate,
  edliRate: rate,
  adminChargesRate: rate,
  wageCeiling: positiveMoney,
  ceilingApplies: z.boolean({ error: "Choose yes or no" }),
  /**
   * Optional: EPS may be taken on contribution wages above the ceiling for
   * members who opted for higher pension (payroll applies it only when
   * contributions are not restricted to the ceiling). Absent = not allowed.
   */
  higherPensionAllowed: z.boolean({ error: "Choose yes or no" }).optional(),
  /** Optional: minimum administrative charges per month for the establishment (ECR); absent = no minimum. */
  adminChargesMinimum: money.optional(),
}).superRefine((v, ctx) => {
  if (v.epsRate > v.employerRate) ctx.addIssue({ code: "custom", path: ["epsRate"], message: "The EPS share is part of the employer contribution and cannot exceed it" });
});

const esiPeriod = z.strictObject({ fromMonth: calendarMonth, toMonth: calendarMonth });
/** Months (1–12) covered by a period that may wrap the year end (Oct–Mar). */
export function periodMonths(p: { fromMonth: number; toMonth: number }): number[] {
  const months: number[] = [];
  for (let m = p.fromMonth; ; m = (m % 12) + 1) {
    months.push(m);
    if (m === p.toMonth || months.length === 12) break;
  }
  return months;
}
export const esiPayload = z.strictObject({
  employeeRate: rate,
  employerRate: rate,
  grossCeiling: positiveMoney,
  contributionPeriods: z.array(esiPeriod).min(1, "Add at least one contribution period").max(12),
}).superRefine((v, ctx) => {
  const seen = new Map<number, number>();
  v.contributionPeriods.forEach((p, i) => {
    for (const m of periodMonths(p)) {
      if (seen.has(m)) ctx.addIssue({ code: "custom", path: ["contributionPeriods", i], message: `Contribution periods overlap in month ${m}` });
      seen.set(m, i);
    }
  });
  if (seen.size !== 12) ctx.addIssue({ code: "custom", path: ["contributionPeriods"], message: "Contribution periods must cover all 12 months exactly once" });
});

const ptSlab = z.strictObject({
  gender: z.enum(GENDERS).default("ALL"),
  /** Monthly gross above this amount (the first slab starts at 0 and includes 0). */
  from: money,
  /** Monthly gross up to and including this amount; null = no upper limit. */
  to: money.nullable(),
  amount: money,
  /** Different amount in specific months (e.g. February). */
  monthOverrides: z.array(z.strictObject({ month: calendarMonth, amount: money })).max(12).default([]),
});
export const ptPayload = z.strictObject({
  slabs: z.array(ptSlab).min(1, "Add at least one slab").max(60),
}).superRefine((v, ctx) => {
  const last = new Map<string, { to: number | null }>();
  v.slabs.forEach((s, i) => {
    const prev = last.get(s.gender);
    const path = ["slabs", i];
    if (!prev && s.from !== 0) ctx.addIssue({ code: "custom", path: [...path, "from"], message: `The first ${genderLabel(s.gender)} slab must start at 0` });
    if (prev) {
      if (prev.to === null) ctx.addIssue({ code: "custom", path, message: `A ${genderLabel(s.gender)} slab with no upper limit must be the last one` });
      else if (s.from !== prev.to) ctx.addIssue({ code: "custom", path: [...path, "from"], message: `Slabs must be in ascending order without gaps or overlaps: this slab should start at ${prev.to}` });
    }
    if (s.to !== null && s.to <= s.from) ctx.addIssue({ code: "custom", path: [...path, "to"], message: "Upper limit must be more than the lower limit" });
    const months = s.monthOverrides.map((o) => o.month);
    if (new Set(months).size !== months.length) ctx.addIssue({ code: "custom", path: [...path, "monthOverrides"], message: "Each month can be overridden only once" });
    last.set(s.gender, { to: s.to });
  });
});

export const lwfPayload = z.strictObject({
  employeeAmount: money,
  employerAmount: money,
  frequency: z.enum(LWF_FREQUENCIES, { error: "Choose how often it is deducted" }),
  deductionMonths: z.array(calendarMonth).max(12),
  /** Monthly wage above which LWF does not apply; null = applies to all wages. */
  wageCeiling: positiveMoney.nullable(),
}).superRefine((v, ctx) => {
  const expected = { MONTHLY: 12, HALF_YEARLY: 2, YEARLY: 1 }[v.frequency];
  if (new Set(v.deductionMonths).size !== v.deductionMonths.length) ctx.addIssue({ code: "custom", path: ["deductionMonths"], message: "Each deduction month can be chosen only once" });
  else if (v.deductionMonths.length !== expected) ctx.addIssue({ code: "custom", path: ["deductionMonths"], message: `Choose exactly ${expected} deduction month${expected === 1 ? "" : "s"} for ${v.frequency.toLowerCase().replace("_", "-")} LWF` });
  if (v.employeeAmount === 0 && v.employerAmount === 0) ctx.addIssue({ code: "custom", path: ["employeeAmount"], message: "Enter the employee or employer contribution" });
});

const minWageRow = z.strictObject({
  industry: text(200),
  zone: text(100),
  skillCategory: z.enum(SKILL_CATEGORIES, { error: "Choose a skill category" }),
  basicPerMonth: positiveMoney.nullable(),
  vdaPerMonth: money.nullable(),
  basicPerDay: positiveMoney.nullable(),
  vdaPerDay: money.nullable(),
}).superRefine((v, ctx) => {
  if (v.basicPerMonth === null && v.basicPerDay === null) ctx.addIssue({ code: "custom", path: ["basicPerMonth"], message: "Enter the monthly or the daily basic rate" });
  if ((v.basicPerMonth === null) !== (v.vdaPerMonth === null)) ctx.addIssue({ code: "custom", path: ["vdaPerMonth"], message: "Enter monthly basic and monthly VDA together (VDA may be 0)" });
  if ((v.basicPerDay === null) !== (v.vdaPerDay === null)) ctx.addIssue({ code: "custom", path: ["vdaPerDay"], message: "Enter daily basic and daily VDA together (VDA may be 0)" });
});
export const minWagePayload = z.strictObject({
  rates: z.array(minWageRow).min(1, "Add at least one wage row").max(500),
}).superRefine((v, ctx) => {
  const seen = new Set<string>();
  v.rates.forEach((r, i) => {
    const key = `${r.industry.toLowerCase()}|${r.zone.toLowerCase()}|${r.skillCategory}`;
    if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["rates", i], message: "This industry, zone and skill category is listed twice" });
    seen.add(key);
  });
});

export const bonusPayload = z.strictObject({
  minPercent: rate,
  maxPercent: rate,
  eligibilityWageCeiling: positiveMoney,
  calculationCeiling: positiveMoney,
  useMinimumWageIfHigher: z.boolean({ error: "Choose yes or no" }),
}).superRefine((v, ctx) => {
  if (v.minPercent > v.maxPercent) ctx.addIssue({ code: "custom", path: ["maxPercent"], message: "Maximum bonus cannot be below the minimum" });
});

export const gratuityPayload = z.strictObject({
  ceilingAmount: positiveMoney,
  daysPerYear: z.number({ error: "Enter the days" }).positive("Must be more than zero").max(365).multipleOf(0.01),
  divisor: z.number({ error: "Enter the divisor" }).positive("Must be more than zero").max(31).multipleOf(0.01),
  minimumServiceYears: z.number({ error: "Enter the years" }).min(0, "Cannot be negative").max(50).multipleOf(0.01),
});

const hours = (max: number) => z.number({ error: "Enter hours" }).positive("Must be more than zero").max(max, `At most ${max} hours`).multipleOf(0.01);
export const otPayload = z.strictObject({
  rateMultiplier: z.number({ error: "Enter the multiplier" }).min(1, "Overtime cannot be paid below the ordinary rate").max(10).multipleOf(0.01),
  maxHoursPerDay: hours(24).nullable(),
  maxHoursPerWeek: hours(168).nullable(),
  maxHoursPerQuarter: hours(2000).nullable(),
}).superRefine((v, ctx) => {
  if (v.maxHoursPerDay === null && v.maxHoursPerWeek === null && v.maxHoursPerQuarter === null) ctx.addIssue({ code: "custom", path: ["maxHoursPerDay"], message: "Enter at least one overtime hours limit" });
});

const tdsSlab = z.strictObject({
  /** Annual taxable income up to and including this amount; null = no upper limit (last slab). */
  upto: positiveMoney.nullable(),
  rate,
});
const surchargeSlab = z.strictObject({
  /** Surcharge applies when taxable income is more than this. */
  above: positiveMoney,
  rate,
});
const sectionCap = z.strictObject({
  section: z.enum(TAX_SECTIONS, { error: "Choose a section" }),
  /** Most that can be claimed in the year; null = no limit. */
  limit: money.nullable(),
});
/** Also accept caps written as an object ({ "80C": 150000, HRA: true }) and store them as table rows. */
function capsAsRows(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  return Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== false && v !== undefined)
    .map(([section, v]) => ({ section, limit: v === true || v === null ? null : v }));
}
export const tdsPayload = z.strictObject({
  regime: z.enum(TAX_REGIMES, { error: "Choose the tax regime" }),
  slabs: z.array(tdsSlab).min(1, "Add at least one slab").max(20),
  standardDeduction: money,
  /** Section 87A: income at or below this gets the rebate; 0 = no rebate. */
  rebateLimit: money,
  /** Largest rebate; absent/null = the whole tax up to the limit. */
  rebateMax: money.nullable().optional(),
  /** Tax just above the rebate limit may not exceed the income above it. */
  rebateMarginalRelief: z.boolean({ error: "Choose yes or no" }),
  cessRate: rate,
  surchargeSlabs: z.array(surchargeSlab).max(10).default([]),
  sectionCaps: z.preprocess(capsAsRows, z.array(sectionCap).max(TAX_SECTIONS.length)).default([]),
  /**
   * Optional: most professional tax deductible from salary in the year
   * (section 16(iii)); null = not deductible under this regime. Absent: the
   * old regime uses the documented company default of 2500 a year
   * (DEFAULT_PT_DEDUCTION_CAP in income-tax.ts) and the new regime allows none.
   */
  professionalTaxCap: money.nullable().optional(),
}).superRefine((v, ctx) => {
  v.slabs.forEach((s, i) => {
    const prev = v.slabs[i - 1];
    if (prev && prev.upto === null) ctx.addIssue({ code: "custom", path: ["slabs", i], message: "A slab with no upper limit must be the last one" });
    else if (prev && s.upto !== null && prev.upto !== null && s.upto <= prev.upto) ctx.addIssue({ code: "custom", path: ["slabs", i, "upto"], message: `Slabs must be in ascending order: this one must go above ${prev.upto}` });
  });
  if (v.slabs.length && v.slabs[v.slabs.length - 1].upto !== null) ctx.addIssue({ code: "custom", path: ["slabs", v.slabs.length - 1, "upto"], message: "The last slab must have no upper limit" });
  v.surchargeSlabs.forEach((s, i) => {
    const prev = v.surchargeSlabs[i - 1];
    if (prev && s.above <= prev.above) ctx.addIssue({ code: "custom", path: ["surchargeSlabs", i, "above"], message: `Surcharge bands must be in ascending order: this one must start above ${prev.above}` });
  });
  const seen = new Set<string>();
  v.sectionCaps.forEach((c, i) => {
    if (seen.has(c.section)) ctx.addIssue({ code: "custom", path: ["sectionCaps", i, "section"], message: "Each section can be listed only once" });
    seen.add(c.section);
  });
  if (v.rebateMax != null && v.rebateLimit === 0) ctx.addIssue({ code: "custom", path: ["rebateMax"], message: "Enter the rebate income limit first" });
});

export const PAYLOAD_SCHEMAS = {
  PF: pfPayload, ESI: esiPayload, PT: ptPayload, LWF: lwfPayload, MIN_WAGE: minWagePayload,
  BONUS: bonusPayload, GRATUITY: gratuityPayload, OT: otPayload, TDS: tdsPayload,
} as const;
export type PayloadFor<K extends RuleKind> = z.output<(typeof PAYLOAD_SCHEMAS)[K]>;
export type PfPayload = PayloadFor<"PF">;
export type EsiPayload = PayloadFor<"ESI">;
export type PtPayload = PayloadFor<"PT">;
export type LwfPayload = PayloadFor<"LWF">;
export type MinWagePayload = PayloadFor<"MIN_WAGE">;
export type BonusPayload = PayloadFor<"BONUS">;
export type GratuityPayload = PayloadFor<"GRATUITY">;
export type OtPayload = PayloadFor<"OT">;
export type TdsPayload = PayloadFor<"TDS">;

// ---------- Plain-language descriptions (drive the form) ----------

export type FieldSpec =
  | { key: string; label: string; type: "number"; unit: string; help?: string; nullable?: string }
  | { key: string; label: string; type: "boolean"; help?: string }
  | { key: string; label: string; type: "select"; options: readonly { value: string; label: string }[]; help?: string; optional?: boolean }
  | { key: string; label: string; type: "text"; help?: string }
  | { key: string; label: string; type: "months"; help?: string }
  | { key: string; label: string; type: "month"; help?: string }
  | { key: string; label: string; type: "table"; rowLabel: string; columns: FieldSpec[]; help?: string };

const opt = <T extends string>(values: readonly T[], labels: Record<T, string>) => values.map((value) => ({ value, label: labels[value] }));
const genderLabels: Record<(typeof GENDERS)[number], string> = { ALL: "Everyone", MALE: "Men", FEMALE: "Women", OTHER: "Other" };
function genderLabel(g: string) { return (genderLabels as Record<string, string>)[g]?.toLowerCase() ?? g; }
export const SKILL_LABELS: Record<(typeof SKILL_CATEGORIES)[number], string> = { UNSKILLED: "Unskilled", SEMI_SKILLED: "Semi-skilled", SKILLED: "Skilled", HIGHLY_SKILLED: "Highly skilled", CLERICAL: "Clerical" };
export const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

export const KIND_META: Record<RuleKind, { label: string; short: string; stateMode: StateMode; summary: string; fields: FieldSpec[] }> = {
  PF: {
    label: "Provident Fund", short: "PF", stateMode: "none",
    summary: "Employee and employer contribution rates under the EPF scheme, as notified.",
    fields: [
      { key: "employeeRate", label: "Employee contribution", type: "number", unit: "% of PF wages" },
      { key: "employerRate", label: "Employer contribution (total)", type: "number", unit: "% of PF wages", help: "Whole employer share, including the part that goes to EPS." },
      { key: "epsRate", label: "Of which to pension (EPS)", type: "number", unit: "% of PF wages", help: "Part of the employer share diverted to the pension scheme." },
      { key: "edliRate", label: "EDLI insurance contribution", type: "number", unit: "% of PF wages", help: "Paid by the employer in addition to its share." },
      { key: "adminChargesRate", label: "Administrative charges", type: "number", unit: "% of PF wages" },
      { key: "wageCeiling", label: "PF wage ceiling", type: "number", unit: "₹ per month" },
      { key: "ceilingApplies", label: "Restrict contributions to the ceiling?", type: "boolean", help: "Yes if contributions are calculated on wages up to the ceiling only." },
      { key: "higherPensionAllowed", label: "Allow EPS above the ceiling for higher-pension members? (optional)", type: "boolean", help: "Yes only if the notification lets members who opted for higher pension contribute to EPS on wages above the ceiling. Applies only when contributions are not restricted to the ceiling. Leave blank if not applicable." },
      { key: "adminChargesMinimum", label: "Minimum administrative charges (optional)", type: "number", unit: "₹ per month", help: "The minimum monthly administrative charges for the establishment, if notified. Leave blank for no minimum." },
    ],
  },
  ESI: {
    label: "Employees' State Insurance", short: "ESI", stateMode: "none",
    summary: "ESI contribution rates, coverage ceiling and contribution periods.",
    fields: [
      { key: "employeeRate", label: "Employee contribution", type: "number", unit: "% of gross wages" },
      { key: "employerRate", label: "Employer contribution", type: "number", unit: "% of gross wages" },
      { key: "grossCeiling", label: "Coverage ceiling", type: "number", unit: "₹ gross per month", help: "Employees earning above this are not covered." },
      { key: "contributionPeriods", label: "Contribution periods", type: "table", rowLabel: "Period", help: "Together the periods must cover all 12 months once.", columns: [
        { key: "fromMonth", label: "From month", type: "month" },
        { key: "toMonth", label: "To month", type: "month" },
      ] },
    ],
  },
  PT: {
    label: "Professional Tax", short: "PT", stateMode: "required",
    summary: "State slabs on monthly gross, with optional separate slabs by gender and month-specific amounts.",
    fields: [
      { key: "slabs", label: "Slabs on monthly gross", type: "table", rowLabel: "Slab", help: "List slabs in ascending order. The first slab of each group starts at 0; each next slab starts where the previous one ends. Gender-specific slabs apply to that gender; others use the 'Everyone' slabs.", columns: [
        { key: "gender", label: "Applies to", type: "select", options: opt(GENDERS, genderLabels) },
        { key: "from", label: "Gross above", type: "number", unit: "₹" },
        { key: "to", label: "Up to (inclusive)", type: "number", unit: "₹", nullable: "No upper limit" },
        { key: "amount", label: "Tax", type: "number", unit: "₹ per month" },
        { key: "monthOverrides", label: "Different amount in a month", type: "table", rowLabel: "Month", columns: [
          { key: "month", label: "Month", type: "month" },
          { key: "amount", label: "Tax that month", type: "number", unit: "₹" },
        ] },
      ] },
    ],
  },
  LWF: {
    label: "Labour Welfare Fund", short: "LWF", stateMode: "required",
    summary: "State labour welfare fund contributions and the months they are deducted.",
    fields: [
      { key: "employeeAmount", label: "Employee contribution", type: "number", unit: "₹ per deduction" },
      { key: "employerAmount", label: "Employer contribution", type: "number", unit: "₹ per deduction" },
      { key: "frequency", label: "Deducted", type: "select", options: opt(LWF_FREQUENCIES, { MONTHLY: "Every month", HALF_YEARLY: "Twice a year", YEARLY: "Once a year" }) },
      { key: "deductionMonths", label: "Deduction months", type: "months", help: "Monthly: all 12. Twice a year: 2. Once a year: 1." },
      { key: "wageCeiling", label: "Applies only up to wages of", type: "number", unit: "₹ per month", nullable: "No wage ceiling" },
    ],
  },
  MIN_WAGE: {
    label: "Minimum Wages", short: "Min. wage", stateMode: "required",
    summary: "Notified basic and variable dearness allowance (VDA) by industry, zone and skill category.",
    fields: [
      { key: "rates", label: "Wage rows", type: "table", rowLabel: "Row", help: "One row per scheduled employment, zone and skill category. Enter the monthly rate, the daily rate, or both, exactly as notified.", columns: [
        { key: "industry", label: "Scheduled employment / industry", type: "text" },
        { key: "zone", label: "Zone / area", type: "text" },
        { key: "skillCategory", label: "Skill category", type: "select", options: opt(SKILL_CATEGORIES, SKILL_LABELS) },
        { key: "basicPerMonth", label: "Basic", type: "number", unit: "₹ per month", nullable: "Not notified monthly" },
        { key: "vdaPerMonth", label: "VDA", type: "number", unit: "₹ per month", nullable: "Not notified monthly" },
        { key: "basicPerDay", label: "Basic", type: "number", unit: "₹ per day", nullable: "Not notified daily" },
        { key: "vdaPerDay", label: "VDA", type: "number", unit: "₹ per day", nullable: "Not notified daily" },
      ] },
    ],
  },
  BONUS: {
    label: "Statutory Bonus", short: "Bonus", stateMode: "optional",
    summary: "Bonus percentage range, eligibility and calculation ceilings.",
    fields: [
      { key: "minPercent", label: "Minimum bonus", type: "number", unit: "% of bonus wages" },
      { key: "maxPercent", label: "Maximum bonus", type: "number", unit: "% of bonus wages" },
      { key: "eligibilityWageCeiling", label: "Eligible if wages do not exceed", type: "number", unit: "₹ per month" },
      { key: "calculationCeiling", label: "Bonus calculated on wages up to", type: "number", unit: "₹ per month" },
      { key: "useMinimumWageIfHigher", label: "Use the minimum wage if it is higher than the calculation ceiling?", type: "boolean" },
    ],
  },
  GRATUITY: {
    label: "Gratuity", short: "Gratuity", stateMode: "optional",
    summary: "Gratuity formula factors and the maximum payable.",
    fields: [
      { key: "ceilingAmount", label: "Maximum gratuity payable", type: "number", unit: "₹" },
      { key: "daysPerYear", label: "Days' wages per completed year", type: "number", unit: "days" },
      { key: "divisor", label: "Divisor for a day's wage", type: "number", unit: "days", help: "Monthly wage ÷ this number = one day's wage." },
      { key: "minimumServiceYears", label: "Minimum continuous service", type: "number", unit: "years" },
    ],
  },
  OT: {
    label: "Overtime", short: "OT", stateMode: "optional",
    summary: "Statutory overtime rate and hour limits.",
    fields: [
      { key: "rateMultiplier", label: "Overtime rate", type: "number", unit: "× ordinary rate" },
      { key: "maxHoursPerDay", label: "Maximum overtime per day", type: "number", unit: "hours", nullable: "No daily limit" },
      { key: "maxHoursPerWeek", label: "Maximum overtime per week", type: "number", unit: "hours", nullable: "No weekly limit" },
      { key: "maxHoursPerQuarter", label: "Maximum overtime per quarter", type: "number", unit: "hours", nullable: "No quarterly limit" },
    ],
  },
  TDS: {
    label: "Income tax (TDS on salary)", short: "TDS", stateMode: "none",
    summary: "Income-tax slabs, standard deduction, section 87A rebate, surcharge, cess and the deductions allowed for one regime and one financial year (1 April – 31 March), from the Finance Act. Publish one rule per regime.",
    fields: [
      { key: "regime", label: "Tax regime", type: "select", options: opt(TAX_REGIMES, { OLD: "Old regime", NEW: "New regime (section 115BAC)" }) },
      { key: "slabs", label: "Tax slabs on annual taxable income", type: "table", rowLabel: "Slab", help: "In ascending order. Each slab starts where the previous one ends (the first at 0); the last slab has no upper limit.", columns: [
        { key: "upto", label: "Income up to (inclusive)", type: "number", unit: "₹ per year", nullable: "No upper limit" },
        { key: "rate", label: "Tax rate", type: "number", unit: "% of income in the slab" },
      ] },
      { key: "standardDeduction", label: "Standard deduction on salary", type: "number", unit: "₹ per year" },
      { key: "rebateLimit", label: "Section 87A rebate: taxable income up to", type: "number", unit: "₹ per year", help: "0 if no rebate applies." },
      { key: "rebateMax", label: "Section 87A rebate: maximum rebate", type: "number", unit: "₹", nullable: "Whole tax (no maximum)" },
      { key: "rebateMarginalRelief", label: "Marginal relief just above the rebate limit?", type: "boolean", help: "Yes if tax on income slightly above the limit may not exceed the income above the limit." },
      { key: "cessRate", label: "Health and education cess", type: "number", unit: "% of tax and surcharge" },
      { key: "surchargeSlabs", label: "Surcharge bands", type: "table", rowLabel: "Band", help: "The band with the highest threshold below the income applies, with marginal relief at each threshold. Leave empty if none.", columns: [
        { key: "above", label: "Taxable income above", type: "number", unit: "₹ per year" },
        { key: "rate", label: "Surcharge", type: "number", unit: "% of tax" },
      ] },
      { key: "professionalTaxCap", label: "Professional tax deduction u/s 16(iii): most allowed in the year (optional)", type: "number", unit: "₹ per year", nullable: "Not deductible under this regime", help: "Leave blank to use the default: up to 2,500 a year under the old regime, none under the new regime." },
      { key: "sectionCaps", label: "Deductions and exemptions allowed", type: "table", rowLabel: "Section", help: "Only the sections listed here reduce taxable income under this regime. Leave the list empty when none are allowed.", columns: [
        { key: "section", label: "Section", type: "select", options: opt(TAX_SECTIONS, TAX_SECTION_LABELS) },
        { key: "limit", label: "Most allowed in the year", type: "number", unit: "₹", nullable: "No limit" },
      ] },
    ],
  },
};

/** Suggested state/UT codes for the state field (any 2–3 letter code is accepted). */
export const STATE_SUGGESTIONS: readonly { code: string; name: string }[] = [
  ["AN", "Andaman and Nicobar Islands"], ["AP", "Andhra Pradesh"], ["AR", "Arunachal Pradesh"], ["AS", "Assam"], ["BR", "Bihar"],
  ["CH", "Chandigarh"], ["CG", "Chhattisgarh"], ["DH", "Dadra and Nagar Haveli and Daman and Diu"], ["DL", "Delhi"], ["GA", "Goa"],
  ["GJ", "Gujarat"], ["HR", "Haryana"], ["HP", "Himachal Pradesh"], ["JK", "Jammu and Kashmir"], ["JH", "Jharkhand"],
  ["KA", "Karnataka"], ["KL", "Kerala"], ["LA", "Ladakh"], ["LD", "Lakshadweep"], ["MP", "Madhya Pradesh"],
  ["MH", "Maharashtra"], ["MN", "Manipur"], ["ML", "Meghalaya"], ["MZ", "Mizoram"], ["NL", "Nagaland"],
  ["OD", "Odisha"], ["PY", "Puducherry"], ["PB", "Punjab"], ["RJ", "Rajasthan"], ["SK", "Sikkim"],
  ["TN", "Tamil Nadu"], ["TS", "Telangana"], ["TR", "Tripura"], ["UP", "Uttar Pradesh"], ["UK", "Uttarakhand"], ["WB", "West Bengal"],
].map(([code, name]) => ({ code, name }));

// ---------- Validation ----------

type Issue = { path: ReadonlyArray<PropertyKey>; message: string };

/** First payload problem as a sentence that names the field and row ("Slab 2 · Up to (inclusive): ..."). */
export function describePayloadIssue(kind: RuleKind, issue: Issue): string {
  let specs: FieldSpec[] = KIND_META[kind].fields;
  const parts: string[] = [];
  for (let i = 0; i < issue.path.length; i++) {
    const key = issue.path[i];
    const spec = specs.find((s) => s.key === key);
    if (!spec) break;
    if (spec.type === "table") {
      const index = issue.path[i + 1];
      if (typeof index === "number") { parts.push(`${spec.rowLabel} ${index + 1}`); i++; specs = spec.columns; continue; }
    }
    parts.push(spec.label);
    break;
  }
  return parts.length ? `${parts.join(" · ")}: ${issue.message}` : issue.message;
}

export function parsePayload<K extends RuleKind>(kind: K, value: unknown):
  | { success: true; data: PayloadFor<K> }
  | { success: false; message: string } {
  const result = PAYLOAD_SCHEMAS[kind].safeParse(value);
  if (result.success) return { success: true, data: result.data as PayloadFor<K> };
  return { success: false, message: describePayloadIssue(kind, result.error.issues[0] ?? { path: [], message: "Invalid values" }) };
}

const SOURCE_HELP = "Cite the government notification: its number and date, or the official link";
export const sourceRefSchema = z.string({ error: SOURCE_HELP }).trim().min(5, SOURCE_HELP).max(500, "Source is too long (500 characters at most)").refine((s) => {
  const url = s.match(/\b[a-z][a-z0-9+.-]*:\/\/\S+/i)?.[0];
  if (url) {
    try { return ["http:", "https:"].includes(new URL(url).protocol); } catch { return false; }
  }
  return /\d/.test(s);
}, SOURCE_HELP);

const stateField = z.union([z.literal(""), z.null(), z.string().trim().toUpperCase().regex(/^[A-Z]{2,3}$/, "State must be a 2–3 letter state/UT code, e.g. MH")]).optional();

export const ruleInputSchema = z.object({
  kind: z.enum(RULE_KINDS, { error: "Choose a rule type" }),
  state: stateField,
  effectiveFrom: dateOnlySchema,
  effectiveTo: z.union([z.literal(""), z.null(), dateOnlySchema]).optional(),
  payload: z.unknown(),
  sourceRef: sourceRefSchema,
  notes: z.string().trim().max(1000, "Notes are too long").nullable().optional(),
});
export type RuleInput = z.input<typeof ruleInputSchema>;

export interface NormalizedRule<K extends RuleKind = RuleKind> {
  kind: K;
  state: string | null;
  effectiveFrom: Date;
  effectiveTo: Date | null;
  payload: PayloadFor<K>;
  sourceRef: string;
  notes: string | null;
}

const MIN_DATE = "1950-01-01";
const MAX_DATE = "2100-12-31";

/** 31 March closing the financial year that starts on `from`, or null when `from` is not a 1 April. */
export function financialYearEnd(from: Date): Date | null {
  if (from.getUTCMonth() !== 3 || from.getUTCDate() !== 1) return null;
  return new Date(Date.UTC(from.getUTCFullYear() + 1, 2, 31));
}

/** Regime of a TDS rule row (from its stored payload), or null when it has none. */
export function tdsRegimeOf(rule: { kind?: string | null; payloadJson?: unknown }): TaxRegimeValue | null {
  if (rule.kind !== "TDS") return null;
  const regime = (rule.payloadJson as { regime?: unknown } | null | undefined)?.regime;
  return regime === "OLD" || regime === "NEW" ? regime : null;
}

/** Validate a whole rule (fields + payload + state/kind fit); throws ApiError(400). */
export function normalizeRule(input: unknown): NormalizedRule {
  const parsed = ruleInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = { kind: "Rule type", state: "State", effectiveFrom: "Effective from", effectiveTo: "Effective to", sourceRef: "Source", notes: "Notes" }[String(issue?.path[0])] ?? "Rule";
    throw new ApiError(400, `${field}: ${issue?.message ?? "invalid"}`);
  }
  const d = parsed.data;
  const state = d.state ? d.state : null;
  const mode = KIND_META[d.kind].stateMode;
  if (mode === "none" && state) throw new ApiError(400, `${KIND_META[d.kind].label} is a central rule; leave the state empty`);
  if (mode === "required" && !state) throw new ApiError(400, `${KIND_META[d.kind].label} is notified state-wise; choose the state`);
  const effectiveFrom = parseDateOnly(d.effectiveFrom)!;
  let effectiveTo = d.effectiveTo ? parseDateOnly(d.effectiveTo)! : null;
  if (d.kind === "TDS") {
    // Income-tax rates are enacted per financial year: the rule covers exactly 1 April – 31 March.
    const fyEnd = financialYearEnd(effectiveFrom);
    if (!fyEnd) throw new ApiError(400, "Income tax rules apply to one financial year: effective from must be 1 April");
    if (effectiveTo && effectiveTo.getTime() !== fyEnd.getTime()) throw new ApiError(400, `Income tax rules apply to one financial year: effective to must be ${ymd(fyEnd)} (or blank)`);
    effectiveTo = fyEnd;
  }
  if (d.effectiveFrom < MIN_DATE || d.effectiveFrom > MAX_DATE || (d.effectiveTo && d.effectiveTo > MAX_DATE)) throw new ApiError(400, "Effective dates must be between 1950 and 2100");
  if (effectiveTo && effectiveTo < effectiveFrom) throw new ApiError(400, "Effective to cannot be before effective from");
  const payload = parsePayload(d.kind, d.payload);
  if (!payload.success) throw new ApiError(400, payload.message);
  return { kind: d.kind, state, effectiveFrom, effectiveTo, payload: payload.data, sourceRef: d.sourceRef, notes: d.notes || null };
}

// ---------- Selection ----------

type RuleDb = Pick<Prisma.TransactionClient, "statutoryRule">;
type DatedRule = Pick<StatutoryRule, "id" | "kind" | "state" | "status" | "effectiveFrom" | "effectiveTo" | "version">;

export const ymd = (d: Date) => d.toISOString().slice(0, 10);
/** Calendar date of `on` (its UTC date part, the repo's convention for date-only values). */
export function calendarDate(on: Date): Date {
  if (Number.isNaN(on.getTime())) throw new ApiError(400, "Invalid date");
  return new Date(Date.UTC(on.getUTCFullYear(), on.getUTCMonth(), on.getUTCDate()));
}
function covers(rule: Pick<DatedRule, "effectiveFrom" | "effectiveTo">, day: Date) {
  return rule.effectiveFrom <= day && (rule.effectiveTo === null || rule.effectiveTo >= day);
}
function range(rule: Pick<DatedRule, "effectiveFrom" | "effectiveTo">) {
  return `${ymd(rule.effectiveFrom)} to ${rule.effectiveTo ? ymd(rule.effectiveTo) : "open"}`;
}
export function scopeLabel(kind: string, state: string | null) {
  const meta = (KIND_META as Record<string, { label: string } | undefined>)[kind];
  return `${meta?.label ?? kind} (${state ?? "central"})`;
}

/**
 * The one PUBLISHED rule in force on `on`: the exact state's rule wins over
 * the central (state-less) one. Two published rules for the same scope on the
 * same day is a data error and throws 409 rather than guessing.
 */
export function selectRule<R extends DatedRule>(rows: R[], query: { kind: string; state?: string | null; on: Date }): R | null {
  const day = calendarDate(query.on);
  const state = query.state ? query.state.trim().toUpperCase() : null;
  const live = rows.filter((r) => r.kind === query.kind && r.status === "PUBLISHED" && covers(r, day));
  for (const scope of state ? [state, null] : [null]) {
    const matches = live.filter((r) => r.state === scope);
    if (matches.length > 1) {
      throw new ApiError(409, `Two published ${scopeLabel(query.kind, scope)} rules apply on ${ymd(day)} (versions ${matches.map((m) => m.version).join(" and ")}). Retire one before running payroll.`);
    }
    if (matches.length === 1) return matches[0];
  }
  return null;
}

export type ResolvedRule<K extends RuleKind> = StatutoryRule & { kind: K; payload: PayloadFor<K> };

/**
 * PUBLISHED rule for kind/state effective on `on`, with its payload parsed;
 * null when none is published. TDS rules exist once per regime (OLD and NEW
 * may both be in force), so a TDS lookup must name the regime.
 */
export async function ruleFor<K extends RuleKind>(db: RuleDb, query: { companyId: string; kind: K; state?: string | null; on: Date; regime?: TaxRegimeValue }): Promise<ResolvedRule<K> | null> {
  const day = calendarDate(query.on);
  const state = query.state ? query.state.trim().toUpperCase() : null;
  if (query.kind === "TDS" && !query.regime) throw new ApiError(500, "Income tax rules are kept per regime: name the regime to look one up");
  const found = await db.statutoryRule.findMany({
    where: {
      companyId: query.companyId, kind: query.kind, status: "PUBLISHED",
      effectiveFrom: { lte: day }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }],
      ...(state ? { AND: [{ OR: [{ state }, { state: null }] }] } : { state: null }),
    },
  });
  const rows = query.kind === "TDS" ? found.filter((r) => tdsRegimeOf(r) === query.regime) : found;
  const rule = selectRule(rows, { kind: query.kind, state, on: day });
  if (!rule) return null;
  const payload = parsePayload(query.kind, rule.payloadJson);
  if (!payload.success) throw new ApiError(409, `Published ${scopeLabel(rule.kind, rule.state)} rule version ${rule.version} has invalid values (${payload.message}); publish a corrected version`);
  return { ...rule, kind: query.kind, payload: payload.data };
}

export interface TimelineGroup {
  kind: RuleKind;
  state: string | null;
  rules: StatutoryRule[];
}

/** Rules grouped by kind and state (central first), each group oldest effective date first. */
export async function listRuleTimeline(db: RuleDb, query: { companyId: string; kind?: RuleKind; state?: string | null; status?: RuleStatusValue; on?: Date }): Promise<TimelineGroup[]> {
  const day = query.on ? calendarDate(query.on) : undefined;
  const rows = await db.statutoryRule.findMany({
    where: {
      companyId: query.companyId,
      ...(query.kind ? { kind: query.kind } : {}),
      ...(query.state !== undefined ? { state: query.state } : {}),
      ...(query.status ? { status: query.status } : {}),
      ...(day ? { effectiveFrom: { lte: day }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: day } }] } : {}),
    },
    orderBy: [{ effectiveFrom: "asc" }, { version: "asc" }],
    take: 2000,
  });
  const groups = new Map<string, TimelineGroup>();
  for (const row of rows) {
    if (!(RULE_KINDS as readonly string[]).includes(row.kind)) continue;
    const key = `${row.kind}|${row.state ?? ""}`;
    if (!groups.has(key)) groups.set(key, { kind: row.kind as RuleKind, state: row.state, rules: [] });
    groups.get(key)!.rules.push(row);
  }
  return [...groups.values()].sort((a, b) =>
    RULE_KINDS.indexOf(a.kind) - RULE_KINDS.indexOf(b.kind) || (a.state ?? "").localeCompare(b.state ?? ""));
}

// ---------- Publish / retire planning ----------

const END = Number.POSITIVE_INFINITY;
const endOf = (r: { effectiveTo: Date | null }) => r.effectiveTo?.getTime() ?? END;

export type PublishStep =
  | { type: "close"; id: string; version: number; effectiveTo: Date }
  | { type: "retire"; id: string; version: number };

/**
 * What publishing `candidate` does to the already-published rules of the same
 * kind and state, or a 409 when it would leave two of them in force on the
 * same day.
 *  - A rule that starts earlier and would otherwise run into the new one is
 *    closed the day before the new effective date (it stays PUBLISHED for its
 *    own past period).
 *  - A rule lying entirely inside the new rule's period is RETIRED, but only
 *    when the candidate is a new version of exactly that rule.
 *  - Anything else (an older rule that would continue after the new rule
 *    ends, a later rule the candidate does not supersede) is refused.
 */
export function planPublish(
  candidate: Pick<StatutoryRule, "id" | "effectiveFrom" | "effectiveTo" | "supersedesId"> & Partial<Pick<StatutoryRule, "kind" | "payloadJson">>,
  published: (Pick<StatutoryRule, "id" | "version" | "effectiveFrom" | "effectiveTo"> & Partial<Pick<StatutoryRule, "kind" | "payloadJson">>)[],
): PublishStep[] {
  const steps: PublishStep[] = [];
  if (candidate.kind === "TDS") {
    // One timeline per regime: an OLD-regime rule never closes or retires a NEW-regime one.
    const regime = tdsRegimeOf(candidate);
    if (!regime) throw new ApiError(409, "The stored values have no tax regime; edit the draft before publishing");
    const fyEnd = financialYearEnd(candidate.effectiveFrom);
    if (!fyEnd || candidate.effectiveTo?.getTime() !== fyEnd.getTime()) {
      throw new ApiError(409, "Income tax rules apply to one financial year (1 April – 31 March): edit the draft so its dates cover exactly one financial year");
    }
    published = published.filter((p) => tdsRegimeOf({ kind: "TDS", payloadJson: p.payloadJson }) === regime);
  }
  const cFrom = candidate.effectiveFrom.getTime();
  const cEnd = endOf(candidate);
  for (const p of published) {
    if (p.id === candidate.id) continue;
    const pFrom = p.effectiveFrom.getTime();
    const pEnd = endOf(p);
    if (pFrom > cEnd || pEnd < cFrom) continue; // no overlap
    if (pFrom < cFrom) {
      if (pEnd > cEnd) {
        throw new ApiError(409, `Published version ${p.version} (${range(p)}) continues after this rule ends on ${ymd(candidate.effectiveTo!)}. Closing it would leave no rule after that date: publish without an end date, or end version ${p.version} first.`);
      }
      steps.push({ type: "close", id: p.id, version: p.version, effectiveTo: addCalendarDays(candidate.effectiveFrom, -1) });
      continue;
    }
    if (pEnd <= cEnd && candidate.supersedesId === p.id) {
      steps.push({ type: "retire", id: p.id, version: p.version });
      continue;
    }
    throw new ApiError(409, `This rule would overlap published version ${p.version} (${range(p)}). ${pEnd <= cEnd ? `Create the change as a new version of version ${p.version}, ` : ""}set an end date before ${ymd(p.effectiveFrom)}, or retire version ${p.version} first.`);
  }
  return steps;
}

/** Dates a retirement changes: [from, to] (to null = open-ended). */
export function planRetire(rule: Pick<StatutoryRule, "effectiveFrom" | "effectiveTo">, lastDay: Date | null):
  | { type: "end"; effectiveTo: Date; changedFrom: Date; changedTo: Date | null }
  | { type: "retire"; changedFrom: Date; changedTo: Date | null } {
  if (!lastDay) return { type: "retire", changedFrom: rule.effectiveFrom, changedTo: rule.effectiveTo };
  if (lastDay < rule.effectiveFrom) throw new ApiError(400, `The last day cannot be before the rule starts (${ymd(rule.effectiveFrom)}); retire it without a last day to withdraw it completely`);
  if (rule.effectiveTo && lastDay >= rule.effectiveTo) throw new ApiError(400, `The rule already ends on ${ymd(rule.effectiveTo)}`);
  return { type: "end", effectiveTo: lastDay, changedFrom: addCalendarDays(lastDay, 1), changedTo: rule.effectiveTo };
}

// ---------- Payroll period guard ----------

type PayrollDb = Pick<Prisma.TransactionClient, "payrollRun" | "$executeRaw" | "$executeRawUnsafe" | "$queryRaw">;
const BLOCKING = ["PROCESSING", "COMPLETED", "LOCKED"] as const;

function monthsBetween(from: string, to: string, limit: number): string[] {
  const out: string[] = [];
  let [y, m] = from.split("-").map(Number);
  while (out.length < limit) {
    const value = `${y}-${String(m).padStart(2, "0")}`;
    if (value > to) break;
    out.push(value);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

/**
 * Refuse a change to the dates [from, to] that would alter a payroll month
 * that is being processed, completed or locked (`statuses`, default
 * PROCESSING / COMPLETED / LOCKED). Recent months are held with the payroll
 * period lock first, so a payroll run cannot start for them while this
 * transaction commits.
 *
 * Callers write rows (rules, salary revisions, canteen rates, enrolments...),
 * so the period lock (db-lock.ts periodLockKey, the same HrmsLock row the
 * period-guard triggers take) is taken SHARED: writers no longer queue behind
 * each other, while a payroll run claiming the month (exclusive lock) still
 * waits for them and they wait for it. Lock and unlock operations keep the
 * exclusive period lock (attendance-lock.ts).
 */
export async function assertPayrollOpen(
  tx: PayrollDb, companyId: string, from: Date, to: Date | null, what: string, now = new Date(),
  options: { statuses?: readonly (typeof BLOCKING)[number][] } = {},
) {
  const fromMonth = ymd(from).slice(0, 7);
  const toMonth = to ? ymd(to).slice(0, 7) : "9999-12";
  const nextMonth = ymd(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))).slice(0, 7);
  const lockUntil = toMonth < nextMonth ? toMonth : nextMonth;
  const recent = monthsBetween(fromMonth, lockUntil, 1200).slice(-24);
  // Ascending month order, like the row triggers, so multi-month writers never deadlock.
  for (const month of recent) await lockKey(tx, periodLockKey(companyId, month), "shared");
  const statuses = options.statuses ?? BLOCKING;
  const runs = await tx.payrollRun.findMany({
    where: { companyId, status: { in: [...statuses] }, month: { gte: fromMonth, lte: toMonth } },
    select: { month: true, status: true }, orderBy: { month: "asc" }, take: 6,
  });
  if (!runs.length) return;
  const list = runs.map((r) => `${r.month} (${r.status.toLowerCase()})`).join(", ");
  if (statuses.length === 1 && statuses[0] === "PROCESSING") {
    throw new ApiError(409, `Payroll is being processed for ${list}. ${what} must wait until that run finishes; try again in a few minutes.`);
  }
  throw new ApiError(409, `Payroll is already processed for ${list}. ${what} would change salaries for that period. Use an effective date after the last processed payroll month, or reopen that payroll first.`);
}

/**
 * The period check a publish or retirement of `kind` needs. Income-tax (TDS)
 * rules apply to a whole financial year and payroll computes TDS year to
 * date: months already paid keep the tax deducted and the remaining months
 * true up to the new rule, so a TDS rule may be published or ended mid-year.
 * Only a run being processed right now blocks it (its TDS would mix rules).
 * Every other kind changes the salary of each month it covers.
 */
export function payrollGuardFor(kind: string): { statuses?: readonly (typeof BLOCKING)[number][] } {
  return kind === "TDS" ? { statuses: ["PROCESSING"] } : {};
}

/** Advisory-lock key serialising writes to one kind/state timeline (both TDS regimes share one lock). */
export function scopeLockKey(companyId: string, kind: string, state: string | null) {
  return `statutory:${companyId}:${kind}:${state ?? "*"}`;
}

// ---------- Payroll-facing helpers ----------

/** Monthly professional tax for a gross, gender and calendar month (1–12) under a PT payload. */
export function professionalTax(payload: PtPayload, input: { monthlyGross: number; gender?: string | null; month: number }): number {
  const own = payload.slabs.filter((s) => s.gender === input.gender);
  const slabs = own.length ? own : payload.slabs.filter((s) => s.gender === "ALL");
  const slab = slabs.find((s) => (s.from === 0 ? input.monthlyGross >= 0 : input.monthlyGross > s.from) && (s.to === null || input.monthlyGross <= s.to));
  if (!slab) return 0;
  return slab.monthOverrides.find((o) => o.month === input.month)?.amount ?? slab.amount;
}

/** Notified minimum-wage row for an industry, zone and skill category (case-insensitive). */
export function minimumWageFor(payload: MinWagePayload, input: { industry: string; zone: string; skillCategory: string }) {
  const norm = (s: string) => s.trim().toLowerCase();
  return payload.rates.find((r) => norm(r.industry) === norm(input.industry) && norm(r.zone) === norm(input.zone) && r.skillCategory === input.skillCategory) ?? null;
}
