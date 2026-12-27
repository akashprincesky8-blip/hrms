import type { Prisma, PrismaClient } from "@prisma/client";
import {
  annualTax, fyOf, fyPayslips, fyRange, loadDeclarationBasis, missingRuleMessage, payslipPfAndPt, payslipTaxableGross, payslipTds,
  salaryDeductions, taxRulesFor, taxableIncomeOf, type TaxRegimeName,
} from "./income-tax";
import { countedOpening } from "./tax-opening";

/**
 * Income tax (TDS u/s 192) on a full and final settlement.
 *
 * Taxable settlement components (salary in the sense of section 17(1)):
 * unpaid salary, notice pay in lieu, arrears, leave encashment (the F&F
 * balance and approved in-service encashments paid with the settlement),
 * overtime, bonus, gratuity and other payables. Fine refunds are not taxed
 * again (the fine was deducted from pay already taxed); notice recovery is
 * not deducted from taxable salary.
 *
 * Exemptions (needs confirmation, so company practice): gratuity u/s 10(10)
 * and leave encashment u/s 10(10AA) are TAXABLE unless HR enters the exempt
 * amount with its basis on the settlement. Nothing here computes an exempt
 * limit.
 *
 * The tax is the year's tax on (taxable salary of completed or approved
 * payroll runs of the financial year + earlier paid settlements of the year +
 * this settlement's taxable amount), less TDS already deducted on them and by
 * a previous employer: the same year-to-date engine as payroll, with nothing
 * projected after the last working day. Deductions: the counted declaration
 * items, employee PF (section 80C) and professional tax (16(iii)) where the
 * rule allows them. The financial year is that of the last working day.
 *
 * The figure is stored in ExitCase.breakdown.tax and reaches Form 16 Part B
 * and the TDS register once the settlement is paid (status CLOSED).
 */

type Db = Prisma.TransactionClient | PrismaClient;

/** Settlement fields that are salary for tax. */
export const FNF_TAXABLE_FIELDS = ["salary", "noticePay", "arrears", "leave", "inServiceEncashment", "overtime", "bonus", "gratuity", "other"] as const;
export type FnfTaxableField = (typeof FNF_TAXABLE_FIELDS)[number];

export interface FnfTax {
  fy: string;
  regime: TaxRegimeName;
  /** Taxable components before exemptions. */
  gross: number;
  exempt: { gratuity: number; leave: number; basis: string | null };
  taxable: number;
  /** TDS on this settlement; null = not computed (no tax rule for the regime). */
  tds: number | null;
  source: string;
  working: string;
}

/** What breakdown.tax holds (also read back by Part B and the register). */
export interface StoredFnfTax extends FnfTax {
  /** TDS deducted in the settlement (the computed figure unless HR entered another with a reason). */
  deducted: number;
}

const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Settlement tax stored on an exit case breakdown, or null (settlements prepared before income tax was computed). */
export function storedFnfTax(breakdown: Prisma.JsonValue | null | undefined): StoredFnfTax | null {
  const tax = (breakdown as { tax?: unknown } | null)?.tax as Partial<StoredFnfTax> | undefined;
  if (!tax || typeof tax !== "object" || typeof tax.fy !== "string") return null;
  const num = (v: unknown) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  return {
    fy: tax.fy, regime: tax.regime === "OLD" ? "OLD" : "NEW",
    gross: num(tax.gross), taxable: num(tax.taxable), tds: tax.tds == null ? null : num(tax.tds), deducted: num(tax.deducted),
    exempt: { gratuity: num(tax.exempt?.gratuity), leave: num(tax.exempt?.leave), basis: typeof tax.exempt?.basis === "string" ? tax.exempt.basis : null },
    source: String(tax.source ?? ""), working: String(tax.working ?? ""),
  };
}

export interface PaidSettlementTax extends StoredFnfTax {
  exitCaseId: string;
  lastDay: string;
  /** Month the settlement was paid (or the repayment recorded); the last working day's month when not recorded. */
  paidMonth: string;
}

/**
 * Paid (CLOSED) settlements of a financial year per employee, with their
 * stored tax. One query for any number of employees.
 */
export async function paidSettlementTax(client: Pick<Db, "exitCase">, companyId: string, employeeIds: string[], fy: string, excludeExitCaseId?: string): Promise<Map<string, PaidSettlementTax[]>> {
  const out = new Map<string, PaidSettlementTax[]>();
  if (!employeeIds.length) return out;
  const { startDate, endDate } = fyRange(fy);
  const rows = await client.exitCase.findMany({
    where: {
      employeeId: { in: employeeIds }, employee: { companyId }, status: "CLOSED", lastDay: { gte: startDate, lte: endDate },
      ...(excludeExitCaseId ? { id: { not: excludeExitCaseId } } : {}),
    },
    select: { id: true, employeeId: true, lastDay: true, paidOn: true, breakdown: true },
    orderBy: { lastDay: "asc" },
  });
  for (const row of rows) {
    const tax = storedFnfTax(row.breakdown);
    if (!tax) continue;
    const list = out.get(row.employeeId) ?? [];
    list.push({ ...tax, exitCaseId: row.id, lastDay: iso(row.lastDay), paidMonth: iso(row.paidOn ?? row.lastDay).slice(0, 7) });
    out.set(row.employeeId, list);
  }
  return out;
}

/** Totals of paid settlements (taxable gross, exempt, taxable, TDS deducted). */
export function settlementTotals(rows: PaidSettlementTax[] | undefined) {
  const list = rows ?? [];
  return {
    gross: r2(list.reduce((s, r) => s + r.gross, 0)),
    exemptGratuity: r2(list.reduce((s, r) => s + r.exempt.gratuity, 0)),
    exemptLeave: r2(list.reduce((s, r) => s + r.exempt.leave, 0)),
    taxable: r2(list.reduce((s, r) => s + r.taxable, 0)),
    tds: r2(list.reduce((s, r) => s + r.deducted, 0)),
  };
}

/** Exempt amounts entered by HR, each limited to the component it exempts. */
export function exemptAmounts(amounts: Partial<Record<FnfTaxableField, number>>, exempt: { gratuity?: number; leave?: number }) {
  const leaveTotal = Math.max(0, (amounts.leave ?? 0) + (amounts.inServiceEncashment ?? 0));
  return {
    gratuity: r2(Math.min(Math.max(0, exempt.gratuity ?? 0), Math.max(0, amounts.gratuity ?? 0))),
    leave: r2(Math.min(Math.max(0, exempt.leave ?? 0), leaveTotal)),
  };
}

/** TDS on a settlement's taxable components (see the file header). */
export async function computeFnfTax(tx: Db, input: {
  companyId: string;
  employeeId: string;
  lastDay: Date;
  amounts: Partial<Record<FnfTaxableField, number>>;
  exempt?: { gratuity?: number; leave?: number; basis?: string | null };
  excludeExitCaseId?: string;
}): Promise<FnfTax> {
  const { companyId, employeeId } = input;
  const fy = fyOf(iso(input.lastDay).slice(0, 7));
  const declaration = await tx.taxDeclaration.findFirst({
    where: { companyId, employeeId, fy },
    select: { id: true, regime: true, status: true, itemsJson: true, previousEmployerJson: true },
  });
  const basis = await loadDeclarationBasis(tx, companyId, declaration);
  const rules = await taxRulesFor(tx, companyId, fy, basis.regime);
  const gross = r2(FNF_TAXABLE_FIELDS.reduce((s, f) => s + Math.max(0, input.amounts[f] ?? 0), 0));
  const exempt = exemptAmounts(input.amounts, input.exempt ?? {});
  const taxable = r2(Math.max(0, gross - exempt.gratuity - exempt.leave));
  const exemptOut = { ...exempt, basis: exempt.gratuity > 0 || exempt.leave > 0 ? input.exempt?.basis?.trim() || null : null };
  if (!rules) {
    return {
      fy, regime: basis.regime, gross, exempt: exemptOut, taxable, tds: null,
      source: `${missingRuleMessage(fy, basis.regime)} (${basis.basis})`,
      working: `TDS not computed: ${missingRuleMessage(fy, basis.regime)} Enter the TDS to deduct, with a reason.`,
    };
  }
  const [slips, earlier] = await Promise.all([
    fyPayslips(tx, companyId, employeeId, fy),
    paidSettlementTax(tx, companyId, [employeeId], fy, input.excludeExitCaseId),
  ]);
  const sum = (f: (s: (typeof slips)[number]) => number) => r2(slips.reduce((t, s) => t + f(s), 0));
  // Opening YTD: paid by this company before its payroll ran here (tax-opening.ts).
  const opening = await countedOpening(tx, companyId, fy, employeeId, slips.map((s) => s.payrollRun.month));
  const slipGross = sum(payslipTaxableGross);
  const ytdGross = r2(slipGross + (opening?.salary ?? 0)), ytdTds = r2(sum(payslipTds) + (opening?.tds ?? 0));
  const ytdPf = r2(sum((s) => payslipPfAndPt(s).pf) + (opening?.pf ?? 0)), ytdPt = r2(sum((s) => payslipPfAndPt(s).pt) + (opening?.pt ?? 0));
  const prior = settlementTotals(earlier.get(employeeId));
  const deductions = salaryDeductions(rules, { items: basis.items, employeePf: ytdPf, professionalTax: ytdPt });
  const previousIncome = basis.previous?.income ?? 0, previousTds = basis.previous?.tds ?? 0;
  const salaryForYear = r2(ytdGross + prior.taxable + taxable);
  const income = taxableIncomeOf({ rules, projectedAnnualGross: salaryForYear, deductions: deductions.total, previousEmployerIncome: previousIncome });
  const tax = annualTax(rules, income);
  const due = tax.total - ytdTds - prior.tds - previousTds;
  // Never more than the settlement's own taxable payments: TDS is deducted from what is paid.
  const tds = Math.max(0, Math.min(Math.round(due), Math.round(gross)));
  const working = [
    `FY ${fy}, ${basis.regime} regime (${basis.basis})`,
    `salary of the year INR ${r2(slipGross).toFixed(2)} on payslips${opening ? ` + INR ${opening.salary.toFixed(2)} opening YTD to ${opening.throughMonth}` : ""}${prior.taxable ? ` + INR ${prior.taxable.toFixed(2)} earlier settlements` : ""} + INR ${taxable.toFixed(2)} taxable in this settlement (INR ${gross.toFixed(2)} less exempt INR ${(exempt.gratuity + exempt.leave).toFixed(2)})`,
    `${previousIncome ? `previous employer INR ${previousIncome.toFixed(2)}, ` : ""}standard deduction INR ${rules.standardDeduction.toFixed(2)}, deductions INR ${deductions.total.toFixed(2)}${deductions.professionalTax ? ` (incl. professional tax INR ${deductions.professionalTax.toFixed(2)})` : ""}`,
    `taxable income INR ${income.toFixed(2)}, tax for the year INR ${tax.total.toFixed(2)}`,
    `less TDS deducted INR ${r2(ytdTds + prior.tds + previousTds).toFixed(2)} = INR ${tds.toFixed(2)}${Math.round(due) > Math.round(gross) ? " (limited to the taxable settlement amount)" : ""}`,
  ].join("; ");
  return { fy, regime: basis.regime, gross, exempt: exemptOut, taxable, tds, source: `${rules.source}; ${basis.basis}`, working };
}
