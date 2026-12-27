import type { Prisma } from "@prisma/client";
import {
  TAX_RUN_STATUSES, declarationBasis, fyMonths, fyOf, fyRange, lastCountedRegimes, missingRuleMessage, monthlyTds,
  monthsRemainingIncluding, payslipPfAndPt, payslipTaxableGross, payslipTds, salaryDeductions, taxRulesFor,
  type TaxRegimeName, type TaxRuleSet,
} from "../income-tax";
import type { TdsContext } from "../rules";
import { loadOpeningBalances, openingFor } from "../tax-opening";

/**
 * TDS for a whole payroll run: the same inputs as employeeTaxContext() in
 * income-tax.ts (regime and amounts from declarationBasis: a SUBMITTED or
 * VERIFIED declaration, or the regime of the last submitted one after a
 * reopen; previous-employer figures; year-to-date taxable gross, TDS,
 * employee PF and professional tax from completed or approved runs of the
 * financial year, plus the opening YTD HR entered for months paid before
 * payroll ran here, src/lib/tax-opening.ts), loaded for every employee in a
 * fixed number of queries.
 *
 * Every employee is on the year-to-date engine whenever the regime has tax
 * rules: the published TDS rule of the regime and year, or, for the new
 * regime without one, the company payroll settings (COMPANY_SETTINGS_SOURCE).
 * One-off earnings are therefore taxed once in the year and earlier months
 * are trued up, instead of the old per-month annualisation. Only the old
 * regime without a published rule falls back to the built-in estimate, with
 * a warning.
 */

type Tx = Prisma.TransactionClient;

export interface EmployeeTax {
  regime: TaxRegimeName;
  rules: TaxRuleSet | null;
  /** Use the year-to-date engine (false = previous estimate). */
  engine: boolean;
  /** Declared / verified items that count (before the rule's section limits). */
  items: { section: string; amount: number }[];
  /** Allowed deductions for the items alone (without PF and PT). */
  deductions: number;
  previousEmployerIncome: number;
  previousEmployerTds: number;
  ytdGross: number;
  ytdTds: number;
  /** Employee PF and professional tax deducted earlier in the year. */
  ytdPf: number;
  ytdPt: number;
  /**
   * Payroll months of the year the employee is still paid for, from the run
   * month: the leaving month ends the projection (null = to March).
   */
  lastMonth: string | null;
  source: string;
  warning: string | null;
}

export async function loadRunTax(tx: Tx, companyId: string, month: string, employeeIds: string[]): Promise<Map<string, EmployeeTax>> {
  const fy = fyOf(month);
  const { startMonth } = fyRange(fy);
  const [newRules, oldRules, declarations, slips, leavers, openings] = await Promise.all([
    taxRulesFor(tx, companyId, fy, "NEW"),
    taxRulesFor(tx, companyId, fy, "OLD"),
    tx.taxDeclaration.findMany({ where: { companyId, fy, employeeId: { in: employeeIds } }, select: { id: true, employeeId: true, regime: true, status: true, itemsJson: true, previousEmployerJson: true } }),
    month > startMonth
      ? tx.payslip.findMany({
          where: { employeeId: { in: employeeIds }, payrollRun: { companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lt: month } } },
          select: { employeeId: true, grossEarnings: true, componentsJson: true, payrollRun: { select: { month: true } } },
        })
      : Promise.resolve([]),
    tx.employee.findMany({ where: { companyId, id: { in: employeeIds }, dateOfLeaving: { not: null } }, select: { id: true, dateOfLeaving: true } }),
    // Opening YTD: paid by this company before its payroll ran here (src/lib/tax-opening.ts).
    loadOpeningBalances(tx, companyId, fy, employeeIds),
  ]);
  const declarationOf = new Map(declarations.map((d) => [d.employeeId, d]));
  const lastCounted = await lastCountedRegimes(tx, companyId, declarations);
  const leavingMonth = new Map(leavers.map((e) => [e.id, e.dateOfLeaving!.toISOString().slice(0, 7)]));
  const ytd = new Map<string, { gross: number; tds: number; pf: number; pt: number }>();
  // An opening YTD covers months before payroll ran here; one that reaches
  // this month or a month calculated here would count pay twice: left out, with a warning.
  const openingWarning = new Map<string, string>();
  for (const [employeeId, balance] of openings) {
    const opening = openingFor(balance, month);
    const overlap = slips.some((slip) => slip.employeeId === employeeId && slip.payrollRun.month <= balance.throughMonth);
    if (opening && !overlap) ytd.set(employeeId, { gross: opening.salary, tds: opening.tds, pf: opening.pf, pt: opening.pt });
    else openingWarning.set(employeeId, `The opening YTD for FY ${fy} runs to ${balance.throughMonth}, which overlaps payroll calculated here; it was left out of TDS. Correct it on the TDS register.`);
  }
  for (const slip of slips) {
    const row = ytd.get(slip.employeeId) ?? { gross: 0, tds: 0, pf: 0, pt: 0 };
    const { pf, pt } = payslipPfAndPt(slip);
    row.gross += payslipTaxableGross(slip);
    row.tds += payslipTds(slip);
    row.pf += pf;
    row.pt += pt;
    ytd.set(slip.employeeId, row);
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const out = new Map<string, EmployeeTax>();
  for (const employeeId of employeeIds) {
    const declaration = declarationOf.get(employeeId) ?? null;
    const basis = declarationBasis(declaration, declaration ? lastCounted.get(declaration.id) ?? null : null);
    const rules = basis.regime === "NEW" ? newRules : oldRules;
    const totals = ytd.get(employeeId) ?? { gross: 0, tds: 0, pf: 0, pt: 0 };
    out.set(employeeId, {
      regime: basis.regime, rules,
      engine: !!rules,
      items: basis.items,
      deductions: rules ? salaryDeductions(rules, { items: basis.items }).total : 0,
      previousEmployerIncome: basis.previous?.income ?? 0,
      previousEmployerTds: basis.previous?.tds ?? 0,
      ytdGross: r2(totals.gross), ytdTds: r2(totals.tds), ytdPf: r2(totals.pf), ytdPt: r2(totals.pt),
      lastMonth: leavingMonth.get(employeeId) ?? null,
      source: rules ? `${rules.source}; ${basis.basis}` : `${missingRuleMessage(fy, basis.regime)} (${basis.basis})`,
      // Said on the payslip and, as a list, on the run (payroll/run/route.ts).
      warning: [rules ? null : `${missingRuleMessage(fy, basis.regime)} TDS used the company-settings estimate (new-regime slabs), not ${basis.regime === "OLD" ? "old" : "new"}-regime tax: publish the rule and recalculate.`, openingWarning.get(employeeId) ?? null].filter(Boolean).join(" ") || null,
    });
  }
  return out;
}

/**
 * Months of the projection from `month` (included): to March, or to the
 * leaving month when the employee leaves within the year. A leaver whose last
 * day is in this month (or earlier) gets 1: nothing is projected after it.
 */
export function projectionMonths(month: string, lastMonth: string | null): number {
  const remaining = monthsRemainingIncluding(month);
  if (!lastMonth) return remaining;
  if (lastMonth <= month) return 1;
  const months = fyMonths(fyOf(month));
  const end = months.indexOf(lastMonth);
  return end < 0 ? remaining : Math.max(1, end - months.indexOf(month) + 1);
}

/**
 * computePayroll's TDS hook for one employee: the year's tax on year-to-date
 * taxable pay, plus this month (one-off earnings counted once), plus the
 * contracted monthly wage for the rest of the projection (to March, or to the
 * leaving month), less TDS already deducted, spread over the months left.
 * Employee PF counts towards section 80C and professional tax towards
 * section 16(iii) where the rule allows them, projected the same way.
 * Returns null (keep the previous estimate) when the engine does not apply.
 */
export function tdsHook(tax: EmployeeTax | undefined, month: string, monthlyWage: number) {
  return (ctx: TdsContext): { amount: number; source: string } | null => {
    if (!tax?.engine || !tax.rules) return null;
    const remaining = projectionMonths(month, tax.lastMonth);
    const future = Math.max(0, remaining - 1);
    const projectedAnnualGross = tax.ytdGross + ctx.taxableGross + monthlyWage * future;
    const deductions = salaryDeductions(tax.rules, {
      items: tax.items,
      employeePf: tax.ytdPf + ctx.pfEmployee * (1 + future),
      professionalTax: tax.ytdPt + ctx.professionalTax * (1 + future),
    }).total;
    const amount = monthlyTds({
      rules: tax.rules, projectedAnnualGross, deductions,
      previousEmployerIncome: tax.previousEmployerIncome, previousEmployerTds: tax.previousEmployerTds,
      tdsDeductedSoFar: tax.ytdTds, monthsRemainingIncludingThis: remaining,
    });
    return { amount, source: `${tax.regime} regime · ${tax.source}` };
  };
}
