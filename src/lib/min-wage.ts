import type { SalaryComponent } from "./rules";
import { minimumWageFor, ruleFor, type MinWagePayload } from "./statutory-rules";
import { ruleSource } from "./payroll/statutory";
import { DA_LIKE_CODES, isDaLike } from "./payroll/codes";

/**
 * Minimum-wage check for a payslip.
 *
 * The notified rate (published MIN_WAGE StatutoryRule of the plant's state)
 * is found by the plant's minimum-wage industry and zone
 * (Location.minWageIndustry / minWageZone) and the employee's skill category
 * (Employee.skillCategory). Nothing is guessed: when any of these is missing,
 * or no row matches, the result says "not checked" and why.
 *
 * Which wage is compared. Notifications fix a minimum RATE of wages as basic
 * plus (variable) dearness allowance. So the employee's figure is the same
 * thing from their salary structure: basic plus the dearness-allowance
 * components (codes DA and VDA, as for PF wages). Overtime, HRA, conveyance,
 * other allowances, bonus, leave encashment and one-off earnings are not part
 * of the minimum rate and are left out; counting them would hide an
 * underpaid basic behind allowances.
 *
 * Pro-rating. Both sides are taken for the days paid as wages: paidDays =
 * workingDaysPerMonth − LOP days (the payroll's own denominator, the same
 * basis the salary is cut on). With a monthly notified rate the minimum is
 * (basic + VDA per month) × paidDays / workingDaysPerMonth; with only a daily
 * rate it is (basic + VDA per day) × paidDays. The employee's figure is their
 * monthly rate of wages × paidDays / workingDaysPerMonth.
 *
 * Below the minimum the payslip carries a warning with the shortfall; pay is
 * never raised automatically. Company policy payrollRules.minWage.block
 * (default false) makes such a payslip block completing and approving the run.
 */

/** Salary component codes treated as dearness allowance (shared with PF wages: payroll/codes.ts). */
export { DA_LIKE_CODES };

/**
 * Both variants carry the same keys (the payslip view reads
 * {checked, reason, industry, zone, skillCategory, required, earned, shortfall}).
 */
export type MinWageResult =
  | {
      checked: false; source: string | null; reason: string;
      state: string | null; industry: string | null; zone: string | null; skillCategory: string | null;
      required: null; earned: null; shortfall: null; belowMinimum: false;
    }
  | {
      checked: true;
      reason: null;
      source: string;
      state: string;
      industry: string;
      zone: string;
      skillCategory: string;
      basis: "MONTHLY" | "DAILY";
      /** Notified basic + VDA, per month or per day (see basis). */
      notifiedRate: number;
      paidDays: number;
      workingDaysPerMonth: number;
      /** Employee's basic + DA per month. */
      rateOfWages: number;
      /** Minimum for the paid days. */
      required: number;
      /** Employee's basic + DA for the paid days. */
      earned: number;
      shortfall: number;
      belowMinimum: boolean;
    };

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Basic plus DA-like earnings (FIXED or percent of basic), per month. */
export function rateOfWages(basic: number, components: readonly SalaryComponent[]): number {
  const da = components
    .filter((c) => c.type === "EARNING" && isDaLike(c.code.trim()))
    .reduce((sum, c) => sum + (c.calcType === "FIXED" ? c.value : (basic * c.value) / 100), 0);
  return round2(basic + da);
}

export interface MinWageInput {
  rule: { source: string; payload: MinWagePayload } | null;
  state: string | null;
  industry: string | null | undefined;
  zone: string | null | undefined;
  skillCategory: string | null | undefined;
  basic: number;
  components: readonly SalaryComponent[];
  workingDaysPerMonth: number;
  lopDays: number;
}

export function checkMinimumWage(input: MinWageInput): MinWageResult {
  const source = input.rule?.source ?? null;
  const missing = (reason: string): MinWageResult => ({
    checked: false, source, reason, state: input.state, industry: input.industry?.trim() || null, zone: input.zone?.trim() || null,
    skillCategory: input.skillCategory || null, required: null, earned: null, shortfall: null, belowMinimum: false,
  });
  if (!input.state) return missing("the employee's plant has no state");
  if (!input.rule) return missing(`no published minimum-wage rule for ${input.state}`);
  if (!input.skillCategory) return missing("the employee has no skill category");
  const industry = input.industry?.trim(), zone = input.zone?.trim();
  if (!industry || !zone) return missing("the plant has no minimum-wage industry and zone");
  const row = minimumWageFor(input.rule.payload, { industry, zone, skillCategory: input.skillCategory });
  if (!row) return missing(`the ${input.state} rule has no row for ${industry}, ${zone}, ${input.skillCategory}`);

  const days = input.workingDaysPerMonth;
  const paidDays = round2(Math.max(0, days - input.lopDays));
  const fraction = days > 0 ? paidDays / days : 0;
  const monthly = row.basicPerMonth !== null && row.vdaPerMonth !== null;
  const notifiedRate = round2(monthly ? row.basicPerMonth! + row.vdaPerMonth! : (row.basicPerDay ?? 0) + (row.vdaPerDay ?? 0));
  const required = round2(monthly ? notifiedRate * fraction : notifiedRate * paidDays);
  const rate = rateOfWages(input.basic, input.components);
  const earned = round2(rate * fraction);
  const shortfall = round2(Math.max(0, required - earned));
  return {
    checked: true, reason: null, source: input.rule.source, state: input.state, industry, zone, skillCategory: input.skillCategory,
    basis: monthly ? "MONTHLY" : "DAILY", notifiedRate, paidDays, workingDaysPerMonth: days,
    rateOfWages: rate, required, earned, shortfall, belowMinimum: shortfall > 0,
  };
}

/** Payslip warning for a result, or null when the wage meets the minimum. */
export function minWageWarning(result: MinWageResult): string | null {
  if (!result.checked) return `Minimum wage not checked: ${result.reason}${result.source ? ` (${result.source})` : ""}`;
  if (!result.belowMinimum) return null;
  const rate = result.basis === "MONTHLY" ? `${result.notifiedRate.toFixed(2)} a month` : `${result.notifiedRate.toFixed(2)} a day`;
  return `Below minimum wage: basic + DA ${result.earned.toFixed(2)} for ${result.paidDays} paid day(s) against ${result.required.toFixed(2)} (${rate}, ${result.industry}, ${result.zone}, ${result.skillCategory}; ${result.source}); shortfall ${result.shortfall.toFixed(2)}. Pay was not raised automatically.`;
}

/** payrollRules.minWage.block: whether a below-minimum payslip blocks the run. Default false. */
export function minWageBlocks(payrollRules: unknown): boolean {
  const minWage = (payrollRules as { minWage?: { block?: unknown } } | null)?.minWage;
  return minWage?.block === true;
}

/** The published MIN_WAGE rule of a state in force on `on`, for callers outside a payroll run. */
export async function minimumWageRule(db: Parameters<typeof ruleFor>[0], companyId: string, state: string, on: Date) {
  const rule = await ruleFor(db, { companyId, kind: "MIN_WAGE", state, on });
  return rule ? { source: ruleSource(rule), payload: rule.payload } : null;
}
