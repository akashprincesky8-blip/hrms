/**
 * Taxable salary of a payslip, shared by the payroll calculation
 * (computePayroll in src/lib/rules.ts, which the settings page also imports,
 * so this module stays free of database imports) and the income-tax
 * year-to-date figures (payslipTaxableGross in src/lib/income-tax.ts).
 */

/**
 * Lines that reduce taxable salary: pay not earned (loss of pay, late-arrival
 * and unpaid gate-pass deductions) and fine refunds (a refund returns pay that
 * was already taxed when the fine was deducted, so it is not salary again).
 */
export const NON_TAXABLE_LINES = ["LOP", "LATE", "GATE", "FINE_REFUND"] as const;

type Line = { code?: unknown; amount?: unknown };

/** Gross earnings less the lines in NON_TAXABLE_LINES (never below zero). */
export function taxableGrossOfLines(grossEarnings: number, lines: readonly Line[]): number {
  const amountOf = (code: string) => lines.filter((line) => line?.code === code).reduce((sum, line) => sum + (Number(line.amount) || 0), 0);
  return Math.max(0, grossEarnings - NON_TAXABLE_LINES.reduce((sum, code) => sum + amountOf(code), 0));
}
