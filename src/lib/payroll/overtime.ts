import type { OvertimeStatus, Prisma, StatutoryRule } from "@prisma/client";
import { ApiError } from "../errors";
import { parsePayload, scopeLabel, selectRule, type OtPayload } from "../statutory-rules";
import { weekStart } from "../utils";

/**
 * Overtime limits: the company OT caps (settings.otRules) and a published OT
 * StatutoryRule (KIND_META.OT in src/lib/statutory-rules.ts: rateMultiplier,
 * maxHoursPerDay, maxHoursPerWeek, maxHoursPerQuarter, each limit nullable).
 *
 * The effective cap is the stricter of the two. Without a published rule the
 * company caps apply exactly as before. Time over a published limit is not
 * paid as overtime and is reported (payslip warning naming the rule), never
 * dropped silently. See docs/PAYROLL_RULES.md, "Overtime limits".
 *
 * Periods: the day is the overtime log's date; the week is the payroll week
 * (weekStart in src/lib/utils.ts, the same week the company weekly cap uses);
 * the quarter is the calendar quarter beginning 1 January, 1 April, 1 July or
 * 1 October.
 */

/** Published OT rule terms for one plant state (state rule first, then central). */
export interface OtRuleTerms {
  rateMultiplier: number;
  maxHoursPerDay: number | null;
  maxHoursPerWeek: number | null;
  maxHoursPerQuarter: number | null;
  /** "rule:<id> v<version>" */
  source: string;
}

/** The company caps (settings.otRules), in hours. */
export interface CompanyOtCaps { dailyCapHours: number; weeklyCapHours: number; monthlyCapHours: number }

/** Overtime already counted before the request being capped, in minutes. */
export interface OtUsage {
  /** Same calendar day (statutory daily limit only; the company daily cap is per request, as before). */
  day: number;
  week: number;
  month: number;
  quarter: number;
}

export type OtLimit = "DAY" | "WEEK" | "QUARTER";
export const OT_LIMIT_LABELS: Record<OtLimit, string> = { DAY: "a day", WEEK: "a week", QUARTER: "a quarter" };

export interface OtCapResult {
  /** Minutes payable as overtime. */
  minutes: number;
  /** What the company caps alone would allow. */
  companyMinutes: number;
  /** companyMinutes - minutes: held back by the published rule. */
  excess: number;
  /** The published limit that held it back (null when none did). */
  limit: OtLimit | null;
}

/** Statutory overtime rate: at least the published rule's multiple; a higher company multiplier still applies. */
export function overtimeRate(multiplier: number, rule: Pick<OtRuleTerms, "rateMultiplier"> | null): number {
  return rule ? Math.max(multiplier, rule.rateMultiplier) : multiplier;
}

/** A published limit in whole minutes (rounded down, never above the limit). */
const limitMinutes = (hours: number | null) => hours === null ? null : Math.floor(hours * 60 + 1e-9);

/** Remaining minutes under each published limit (null = the rule sets no such limit). */
export function statutoryRemaining(rule: OtRuleTerms | null, used: Omit<OtUsage, "month">): Record<OtLimit, number | null> {
  const left = (hours: number | null, usedMinutes: number) => {
    const cap = limitMinutes(hours);
    return cap === null ? null : Math.max(0, cap - usedMinutes);
  };
  return {
    DAY: left(rule?.maxHoursPerDay ?? null, used.day),
    WEEK: left(rule?.maxHoursPerWeek ?? null, used.week),
    QUARTER: left(rule?.maxHoursPerQuarter ?? null, used.quarter),
  };
}

/**
 * Minutes of one overtime request payable as overtime: `requested` (already
 * limited to time actually worked) under the company caps and the published
 * rule's limits, whichever is stricter.
 */
export function capOvertime(requested: number, used: OtUsage, caps: CompanyOtCaps, rule: OtRuleTerms | null): OtCapResult {
  const companyMinutes = Math.max(0, Math.min(
    requested,
    caps.dailyCapHours * 60,
    caps.weeklyCapHours * 60 - used.week,
    caps.monthlyCapHours * 60 - used.month,
  ));
  let minutes = companyMinutes;
  let limit: OtLimit | null = null;
  const remaining = statutoryRemaining(rule, used);
  for (const key of ["DAY", "WEEK", "QUARTER"] as const) {
    const left = remaining[key];
    if (left !== null && left < minutes) { minutes = left; limit = key; }
  }
  return { minutes, companyMinutes, excess: companyMinutes - minutes, limit };
}

/** First day (UTC) of the calendar quarter containing `date`. */
export function quarterStart(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), Math.floor(date.getUTCMonth() / 3) * 3, 1));
}

/** Parses a published OT rule row into its terms (409 when its stored values are invalid). */
export function otRuleTerms(row: StatutoryRule, source: string): OtRuleTerms {
  const payload = parsePayload("OT", row.payloadJson);
  if (!payload.success) throw new ApiError(409, `Published ${scopeLabel(row.kind, row.state)} rule version ${row.version} has invalid values (${payload.message}); publish a corrected version`);
  const data = payload.data as OtPayload;
  return { rateMultiplier: data.rateMultiplier, maxHoursPerDay: data.maxHoursPerDay, maxHoursPerWeek: data.maxHoursPerWeek, maxHoursPerQuarter: data.maxHoursPerQuarter, source };
}

/** Payslip warning for overtime held back by the published rule (null when nothing was). */
export function otExcessWarning(rule: OtRuleTerms, excess: Partial<Record<OtLimit, number>>): string | null {
  const parts = (["DAY", "WEEK", "QUARTER"] as const).filter((key) => (excess[key] ?? 0) > 0).map((key) => {
    const hours = key === "DAY" ? rule.maxHoursPerDay : key === "WEEK" ? rule.maxHoursPerWeek : rule.maxHoursPerQuarter;
    return `${((excess[key] ?? 0) / 60).toFixed(2)} h over the limit of ${hours} h ${OT_LIMIT_LABELS[key]}`;
  });
  if (!parts.length) return null;
  const total = Object.values(excess).reduce((sum, value) => sum + (value ?? 0), 0);
  return `Overtime of ${(total / 60).toFixed(2)} h not paid as overtime: ${parts.join("; ")} under the published OT rule ${rule.source}. Review the approved overtime.`;
}

type Tx = Pick<Prisma.TransactionClient, "statutoryRule" | "overtimeLog">;
const COUNTED: OvertimeStatus[] = ["APPROVED", "PAID"];

/**
 * For overtime approval (not yet called there): minutes still allowed on
 * `date` under the published OT rule of the plant `state`, from the
 * employee's approved or paid overtime earlier that day, week and quarter
 * (the log being decided excluded). `minutes` null = no published limit
 * applies; take the smaller of this and the company cap remaining.
 */
export async function statutoryOtRemaining(tx: Tx, input: { companyId: string; employeeId: string; date: Date; state: string | null; excludeLogId?: string }): Promise<{ minutes: number | null; limit: OtLimit | null; rule: OtRuleTerms | null }> {
  const { companyId, employeeId, date } = input;
  const rows = await tx.statutoryRule.findMany({ where: { companyId, kind: "OT", status: "PUBLISHED", effectiveFrom: { lte: date }, OR: [{ effectiveTo: null }, { effectiveTo: { gte: date } }] } });
  const row = selectRule(rows, { kind: "OT", state: input.state, on: date });
  if (!row) return { minutes: null, limit: null, rule: null };
  const rule = otRuleTerms(row, `rule:${row.id} v${row.version}`);
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const from = [quarterStart(day), weekStart(day)].sort((a, b) => a.getTime() - b.getTime())[0];
  const logs = await tx.overtimeLog.findMany({
    where: { companyId, employeeId, date: { gte: from, lte: day }, status: { in: COUNTED }, ...(input.excludeLogId ? { id: { not: input.excludeLogId } } : {}) },
    select: { date: true, actualMinutes: true, payableMinutes: true },
  });
  const sum = (since: Date) => logs.filter((log) => log.date >= since).reduce((total, log) => total + (log.payableMinutes ?? log.actualMinutes), 0);
  const remaining = statutoryRemaining(rule, { day: sum(day), week: sum(weekStart(day)), quarter: sum(quarterStart(day)) });
  let minutes: number | null = null, limit: OtLimit | null = null;
  for (const key of ["DAY", "WEEK", "QUARTER"] as const) {
    const left = remaining[key];
    if (left !== null && (minutes === null || left < minutes)) { minutes = left; limit = key; }
  }
  return { minutes, limit, rule };
}
