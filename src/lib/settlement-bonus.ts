import type { Prisma, PrismaClient } from "@prisma/client";
import { TAX_RUN_STATUSES, fyOf, fyRange } from "./income-tax";
import { isDaLike } from "./payroll/codes";
import { ruleFor, type BonusPayload } from "./statutory-rules";

/**
 * Statutory bonus calculator (Payment of Bonus Act), read-only: a suggestion
 * for the F&F settlement and the bonus report, never a payment.
 *
 * Every figure comes from the published BONUS rule in force (the plant
 * state's rule wins over the central one): eligibility wage ceiling,
 * calculation ceiling, minimum and maximum percentage. Without a published
 * rule nothing is computed. Bonus wages of a month are the basic and
 * dearness allowance (DA_LIKE_CODES) lines of the payslip of a completed or
 * approved run, reduced in proportion to loss-of-pay days, each month taken
 * up to the calculation ceiling. The accounting year is the financial year
 * (April-March).
 *
 * Not checked here (confirm before paying): the minimum days worked in the
 * year, the minimum wage when the rule says to use it if higher, the
 * allocable surplus (bonus above the minimum percentage) and bonus already
 * paid for the year.
 */

type Db = Prisma.TransactionClient | PrismaClient;

export interface BonusMonth { month: string; wages: number; counted: number }

export interface BonusResult {
  /** null when no rule is published. */
  eligible: boolean | null;
  monthlyWage: number;
  months: BonusMonth[];
  bonusWages: number;
  minPercent: number | null;
  maxPercent: number | null;
  minimum: number | null;
  maximum: number | null;
  source: string;
  working: string;
  notes: string[];
}

/** Financial (accounting) year of a date, e.g. 2026-27. */
export const fyOfDate = (d: Date) => fyOf(d.toISOString().slice(0, 7));

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

const NOT_CHECKED = [
  "Minimum days worked in the year is not checked.",
  "Bonus above the minimum percentage depends on the allocable surplus.",
  "Deduct any bonus already paid for the year.",
];

/** Bonus under a BONUS rule payload for the contracted monthly wage (basic + DA) and the bonus wages of each month. */
export function statutoryBonus(payload: BonusPayload, input: { monthlyWage: number; months: { month: string; wages: number }[]; source: string }): BonusResult {
  const eligible = input.monthlyWage <= payload.eligibilityWageCeiling;
  const months = input.months.map((m) => ({ month: m.month, wages: r2(m.wages), counted: r2(Math.min(Math.max(0, m.wages), payload.calculationCeiling)) }));
  const bonusWages = r2(months.reduce((s, m) => s + m.counted, 0));
  const minimum = eligible ? r2((bonusWages * payload.minPercent) / 100) : 0;
  const maximum = eligible ? r2((bonusWages * payload.maxPercent) / 100) : 0;
  const notes = [...NOT_CHECKED, ...(payload.useMinimumWageIfHigher ? ["The rule uses the minimum wage when it is higher than the calculation ceiling: check it, it is not applied here."] : [])];
  const working = eligible
    ? `Basic + DA INR ${input.monthlyWage.toFixed(2)} a month is within the eligibility ceiling of INR ${payload.eligibilityWageCeiling.toFixed(2)}; bonus wages of ${months.length} month(s), each up to INR ${payload.calculationCeiling.toFixed(2)}, = INR ${bonusWages.toFixed(2)}; at ${payload.minPercent}% = INR ${minimum.toFixed(2)} (at ${payload.maxPercent}% = INR ${maximum.toFixed(2)})`
    : `Not eligible: basic + DA INR ${input.monthlyWage.toFixed(2)} a month is above the eligibility ceiling of INR ${payload.eligibilityWageCeiling.toFixed(2)}`;
  return { eligible, monthlyWage: r2(input.monthlyWage), months, bonusWages, minPercent: payload.minPercent, maxPercent: payload.maxPercent, minimum, maximum, source: input.source, working, notes };
}

type SlipLine = { code?: unknown; type?: unknown; amount?: unknown };

/** Bonus wages earned on a payslip: basic and DA lines, less the loss-of-pay share of the month. */
export function payslipBonusWages(slip: { paidDays: Prisma.Decimal | number; lopDays: Prisma.Decimal | number; componentsJson: Prisma.JsonValue }): number {
  const lines = ((slip.componentsJson as { lines?: unknown } | null)?.lines ?? []) as SlipLine[];
  const wages = (Array.isArray(lines) ? lines : [])
    .filter((l) => l?.type === "EARNING" && typeof l.code === "string" && (l.code.toUpperCase() === "BASIC" || isDaLike(l.code.trim())))
    .reduce((s, l) => s + (Number(l.amount) || 0), 0);
  const paid = Number(slip.paidDays), lop = Number(slip.lopDays);
  const share = paid + lop > 0 ? paid / (paid + lop) : 1;
  return r2(wages * Math.min(1, Math.max(0, share)));
}

/** Bonus wages per month for employees in a financial year (completed or approved runs), one query. */
export async function bonusWagesByEmployee(client: Pick<Db, "payslip">, companyId: string, employeeIds: string[], fy: string, untilMonth?: string): Promise<Map<string, { month: string; wages: number }[]>> {
  const out = new Map<string, { month: string; wages: number }[]>();
  if (!employeeIds.length) return out;
  const { startMonth, endMonth } = fyRange(fy);
  const slips = await client.payslip.findMany({
    where: { employeeId: { in: employeeIds }, payrollRun: { companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: untilMonth && untilMonth < endMonth ? untilMonth : endMonth } } },
    select: { employeeId: true, paidDays: true, lopDays: true, componentsJson: true, payrollRun: { select: { month: true } } },
    orderBy: { payrollRun: { month: "asc" } },
  });
  for (const slip of slips) {
    const list = out.get(slip.employeeId) ?? [];
    list.push({ month: slip.payrollRun.month, wages: payslipBonusWages(slip) });
    out.set(slip.employeeId, list);
  }
  return out;
}

/** The published BONUS rule for a state and day, as payload + label; null when none. */
export async function bonusRule(client: Pick<Db, "statutoryRule">, companyId: string, state: string | null, on: Date) {
  const rule = await ruleFor(client, { companyId, kind: "BONUS", state, on });
  return rule ? { payload: rule.payload, source: `published bonus rule v${rule.version} (${rule.sourceRef})` } : null;
}

/** Result when no BONUS rule is published: nothing computed. */
export function noBonusRule(monthlyWage: number): BonusResult {
  return {
    eligible: null, monthlyWage: r2(monthlyWage), months: [], bonusWages: 0, minPercent: null, maxPercent: null, minimum: null, maximum: null,
    source: "no published bonus rule", working: "Statutory bonus not computed: no published bonus rule. Publish the BONUS rule under Statutory rules, or enter the bonus agreed.", notes: [],
  };
}
