import type { Prisma } from "@prisma/client";
import {
  COMPANY_SETTINGS_SOURCE, TAX_RUN_STATUSES, allowedDeductions, countedItems, fyOf, fyRange, missingRuleMessage,
  monthlyTds, monthsRemainingIncluding, payslipTaxableGross, payslipTds, readPreviousEmployer, taxRulesFor,
  type TaxRegimeName, type TaxRuleSet,
} from "../income-tax";
import type { TdsContext } from "../rules";

/**
 * TDS for a whole payroll run: the same inputs as employeeTaxContext() in
 * income-tax.ts (regime and deductions from a SUBMITTED/VERIFIED declaration,
 * previous-employer figures, year-to-date taxable gross and TDS from completed
 * or approved runs of the financial year), loaded for every employee in a
 * fixed number of queries instead of several per employee.
 *
 * Compatibility: an employee is moved to the year-to-date engine only when
 * there is something new to apply — a published TDS rule for the regime and
 * year, or a submitted/verified declaration. Otherwise payroll keeps the
 * previous annualised estimate from the company settings, so companies that
 * have not set up income tax get the same payslips as before.
 */

type Tx = Prisma.TransactionClient;

export interface EmployeeTax {
  regime: TaxRegimeName;
  rules: TaxRuleSet | null;
  /** Use the year-to-date engine (false = previous estimate). */
  engine: boolean;
  deductions: number;
  previousEmployerIncome: number;
  previousEmployerTds: number;
  ytdGross: number;
  ytdTds: number;
  source: string;
  warning: string | null;
}

export async function loadRunTax(tx: Tx, companyId: string, month: string, employeeIds: string[]): Promise<Map<string, EmployeeTax>> {
  const fy = fyOf(month);
  const { startMonth } = fyRange(fy);
  const [newRules, oldRules, declarations, slips] = await Promise.all([
    taxRulesFor(tx, companyId, fy, "NEW"),
    taxRulesFor(tx, companyId, fy, "OLD"),
    tx.taxDeclaration.findMany({ where: { companyId, fy, employeeId: { in: employeeIds } }, select: { employeeId: true, regime: true, status: true, itemsJson: true, previousEmployerJson: true } }),
    month > startMonth
      ? tx.payslip.findMany({
          where: { employeeId: { in: employeeIds }, payrollRun: { companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lt: month } } },
          select: { employeeId: true, grossEarnings: true, componentsJson: true },
        })
      : Promise.resolve([]),
  ]);
  const declarationOf = new Map(declarations.map((d) => [d.employeeId, d]));
  const ytd = new Map<string, { gross: number; tds: number }>();
  for (const slip of slips) {
    const row = ytd.get(slip.employeeId) ?? { gross: 0, tds: 0 };
    row.gross += payslipTaxableGross(slip);
    row.tds += payslipTds(slip);
    ytd.set(slip.employeeId, row);
  }
  const out = new Map<string, EmployeeTax>();
  for (const employeeId of employeeIds) {
    const declaration = declarationOf.get(employeeId) ?? null;
    const counts = !!declaration && (declaration.status === "SUBMITTED" || declaration.status === "VERIFIED");
    const regime: TaxRegimeName = declaration && counts ? declaration.regime : "NEW";
    const rules = regime === "NEW" ? newRules : oldRules;
    const basis = !declaration ? "no declaration (new regime by default)"
      : declaration.status === "VERIFIED" ? "verified declaration"
        : declaration.status === "SUBMITTED" ? "submitted declaration (not yet verified)"
          : `${declaration.status.toLowerCase()} declaration ignored (new regime by default)`;
    const previous = declaration && counts ? readPreviousEmployer(declaration.previousEmployerJson) : null;
    const totals = ytd.get(employeeId) ?? { gross: 0, tds: 0 };
    const published = !!rules && rules.source !== COMPANY_SETTINGS_SOURCE;
    out.set(employeeId, {
      regime, rules,
      engine: !!rules && (published || counts),
      deductions: rules ? allowedDeductions(rules, countedItems(declaration)).total : 0,
      previousEmployerIncome: previous?.income ?? 0,
      previousEmployerTds: previous?.tds ?? 0,
      ytdGross: Math.round(totals.gross * 100) / 100,
      ytdTds: Math.round(totals.tds * 100) / 100,
      source: rules ? `${rules.source}; ${basis}` : `${missingRuleMessage(fy, regime)} (${basis})`,
      warning: rules ? null : `${missingRuleMessage(fy, regime)} TDS used the company-settings estimate.`,
    });
  }
  return out;
}

/**
 * computePayroll's TDS hook for one employee: the year's tax on year-to-date
 * taxable pay, plus this month (one-off earnings counted once), plus the
 * contracted monthly wage for the rest of the year, less TDS already deducted,
 * spread over the months left. Returns null (keep the previous estimate) when
 * the engine does not apply.
 */
export function tdsHook(tax: EmployeeTax | undefined, month: string, monthlyWage: number) {
  return (ctx: TdsContext): { amount: number; source: string } | null => {
    if (!tax?.engine || !tax.rules) return null;
    const remaining = monthsRemainingIncluding(month);
    const projectedAnnualGross = tax.ytdGross + ctx.taxableGross + monthlyWage * Math.max(0, remaining - 1);
    const amount = monthlyTds({
      rules: tax.rules, projectedAnnualGross, deductions: tax.deductions,
      previousEmployerIncome: tax.previousEmployerIncome, previousEmployerTds: tax.previousEmployerTds,
      tdsDeductedSoFar: tax.ytdTds, monthsRemainingIncludingThis: remaining,
    });
    return { amount, source: `${tax.regime} regime · ${tax.source}` };
  };
}
