import type { Prisma, PrismaClient } from "@prisma/client";
import { ApiError } from "./errors";
import { getCompanySettings } from "./attendance";
import { ruleFor, type TdsPayload } from "./statutory-rules";

/**
 * Income tax on salary (TDS u/s 192): rule resolution and the arithmetic.
 *
 * No rate, slab, rebate, cess, surcharge or section limit lives in this file.
 * They come from the published TDS statutory rule of the regime and financial
 * year (entered from the Finance Act with a source, immutable once published).
 * When the NEW regime has no published rule for the year, the company payroll
 * settings (tdsSlabs / tdsRebateLimit / tdsCessRate / standardDeduction) are
 * used and the result says so (`source: "company payroll settings"`); those
 * settings carry no surcharge and allow no deductions. The OLD regime has no
 * fallback: without a published rule `taxRulesFor` returns null and callers
 * must refuse to compute.
 *
 * What `annualTax` implements, in order:
 *  1. Slab tax on taxable income (each slab's rate on the part of income in it).
 *  2. Section 87A rebate: income at or below `rebateLimit` gets back the slab
 *     tax, at most `rebateMax` when set. With `rebateMarginalRelief`, tax on
 *     income above the limit is capped at the income above the limit (the
 *     excess is reported as part of `rebate`).
 *  3. Surcharge: the band with the highest `above` below the income applies to
 *     the tax after rebate, with marginal relief at that threshold (tax plus
 *     surcharge may not exceed the tax plus surcharge at the threshold plus
 *     the income above it).
 *  4. Cess at `cessRate` on tax after rebate plus surcharge.
 * Amounts are rounded to the rupee; section 288A/288B rounding to the nearest
 * ten is not applied.
 */

export type TaxRegimeName = "OLD" | "NEW";

export interface TaxRuleSet {
  regime: TaxRegimeName;
  slabs: { upto: number | null; rate: number }[];
  standardDeduction: number;
  rebateLimit: number;
  rebateMax?: number;
  /** Marginal relief just above the rebate limit (see annualTax). */
  rebateMarginalRelief?: boolean;
  cessRate: number;
  surchargeSlabs?: { above: number; rate: number }[];
  /** Allowed sections: a number is the yearly limit, true = no limit, false/absent = not allowed. */
  sectionCaps?: Record<string, number | boolean>;
  source: string;
}

type Db = Prisma.TransactionClient | PrismaClient;

export const COMPANY_SETTINGS_SOURCE = "company payroll settings";
const FY = /^(\d{4})-(\d{2})$/;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

// ---------- Financial year helpers ----------

/** Financial year ("2026-27") of a payroll month ("2026-04" and "2027-03" are both in 2026-27). */
export function fyOf(month: string): string {
  const m = MONTH.exec(month);
  if (!m) throw new ApiError(400, "Month must be in YYYY-MM format");
  const year = Number(m[1]);
  const start = Number(m[2]) >= 4 ? year : year - 1;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

/** Whether a string is a well-formed financial year such as "2026-27". */
export function isFy(fy: unknown): fy is string {
  if (typeof fy !== "string") return false;
  const m = FY.exec(fy);
  return !!m && Number(m[2]) === (Number(m[1]) + 1) % 100;
}

/** First and last month, first and last day of a financial year. */
export function fyRange(fy: string) {
  if (!isFy(fy)) throw new ApiError(400, "Financial year must look like 2026-27");
  const start = Number(fy.slice(0, 4));
  return {
    startMonth: `${start}-04`,
    endMonth: `${start + 1}-03`,
    startDate: new Date(Date.UTC(start, 3, 1)),
    endDate: new Date(Date.UTC(start + 1, 2, 31)),
  };
}

/** The twelve payroll months of a financial year, April first. */
export function fyMonths(fy: string): string[] {
  const start = Number(fyRange(fy).startMonth.slice(0, 4));
  return Array.from({ length: 12 }, (_, i) => {
    const m = ((3 + i) % 12) + 1;
    return `${m >= 4 ? start : start + 1}-${String(m).padStart(2, "0")}`;
  });
}

/** Months of the financial year from `month` to March, `month` included. */
export function monthsRemainingIncluding(month: string): number {
  const months = fyMonths(fyOf(month));
  return months.length - months.indexOf(month);
}

/** Quarter (1–4) of a payroll month within its financial year: Apr–Jun = 1 … Jan–Mar = 4. */
export function fyQuarter(month: string): 1 | 2 | 3 | 4 {
  const idx = fyMonths(fyOf(month)).indexOf(month);
  return (Math.floor(idx / 3) + 1) as 1 | 2 | 3 | 4;
}

// ---------- Rules ----------

function fromPayload(payload: TdsPayload, source: string): TaxRuleSet {
  return {
    regime: payload.regime,
    slabs: payload.slabs.map((s) => ({ upto: s.upto, rate: s.rate })),
    standardDeduction: payload.standardDeduction,
    rebateLimit: payload.rebateLimit,
    ...(payload.rebateMax != null ? { rebateMax: payload.rebateMax } : {}),
    rebateMarginalRelief: payload.rebateMarginalRelief,
    cessRate: payload.cessRate,
    surchargeSlabs: payload.surchargeSlabs.map((s) => ({ above: s.above, rate: s.rate })),
    sectionCaps: Object.fromEntries(payload.sectionCaps.map((c) => [c.section, c.limit === null ? true : c.limit])),
    source,
  };
}

/**
 * Tax rules of a regime for a financial year: the published TDS statutory rule
 * in force on 1 April of that year; for the NEW regime without one, the
 * company payroll settings; for the OLD regime without one, null.
 */
export async function taxRulesFor(db: Db, companyId: string, fy: string, regime: TaxRegimeName): Promise<TaxRuleSet | null> {
  const { startDate } = fyRange(fy);
  const rule = await ruleFor(db, { companyId, kind: "TDS", on: startDate, regime });
  if (rule) return fromPayload(rule.payload, `Published TDS rule v${rule.version} (${rule.sourceRef})`);
  if (regime === "OLD") return null;
  const { payrollRules } = await getCompanySettings(companyId, db);
  return {
    regime: "NEW",
    // The settings mark the open top slab with a huge number; treat it as "no upper limit".
    slabs: (payrollRules.tdsSlabs ?? []).map((s, i, all) => ({ upto: i === all.length - 1 || s.upto >= Number.MAX_SAFE_INTEGER ? null : s.upto, rate: s.rate })),
    standardDeduction: payrollRules.standardDeduction ?? 0,
    rebateLimit: payrollRules.tdsRebateLimit ?? 0,
    // The payroll settings' tax estimate has always applied marginal relief above the rebate limit.
    rebateMarginalRelief: true,
    cessRate: payrollRules.tdsCessRate ?? 0,
    surchargeSlabs: [],
    sectionCaps: {},
    source: COMPANY_SETTINGS_SOURCE,
  };
}

/** Message for HR when the OLD regime cannot be computed. */
export function missingRuleMessage(fy: string, regime: TaxRegimeName) {
  return `No published ${regime === "OLD" ? "old" : "new"}-regime income tax rule for FY ${fy}. Publish one under Statutory rules (Income tax) before computing tax under this regime.`;
}

// ---------- Arithmetic ----------

const rupee = (n: number) => Math.round(n);

/** Deductions and exemptions the rule allows, per section and in total. */
export function allowedDeductions(rules: TaxRuleSet, items: { section: string; amount: number }[]): { total: number; bySection: Record<string, number> } {
  const claimed = new Map<string, number>();
  for (const item of items) {
    const amount = Number(item.amount);
    if (!item.section || !Number.isFinite(amount) || amount <= 0) continue;
    claimed.set(item.section, (claimed.get(item.section) ?? 0) + amount);
  }
  const bySection: Record<string, number> = {};
  let total = 0;
  for (const [section, amount] of claimed) {
    const cap = rules.sectionCaps?.[section];
    const allowed = cap === true ? amount : typeof cap === "number" ? Math.min(amount, Math.max(0, cap)) : 0;
    bySection[section] = rupee(allowed);
    total += bySection[section];
  }
  return { total, bySection };
}

function slabTax(rules: TaxRuleSet, income: number): number {
  let tax = 0;
  let last = 0;
  for (const slab of rules.slabs) {
    const top = slab.upto ?? Number.POSITIVE_INFINITY;
    tax += (Math.max(0, Math.min(income, top) - last) * slab.rate) / 100;
    last = top;
    if (income <= top) break;
  }
  return tax;
}

function rebateOn(rules: TaxRuleSet, income: number, tax: number): number {
  const limit = rules.rebateLimit ?? 0;
  if (limit <= 0) return 0;
  if (income <= limit) return Math.min(tax, rules.rebateMax ?? tax);
  if (rules.rebateMarginalRelief) return Math.max(0, tax - (income - limit));
  return 0;
}

function surchargeBand(rules: TaxRuleSet, income: number) {
  return [...(rules.surchargeSlabs ?? [])].sort((a, b) => b.above - a.above).find((s) => income > s.above) ?? null;
}

/** Tax after rebate plus surcharge (before cess), unrounded. */
function beforeCess(rules: TaxRuleSet, income: number): { tax: number; rebate: number; surcharge: number } {
  const tax = slabTax(rules, income);
  const rebate = rebateOn(rules, income, tax);
  const net = tax - rebate;
  const band = surchargeBand(rules, income);
  if (!band) return { tax, rebate, surcharge: 0 };
  const raw = (net * band.rate) / 100;
  const atThreshold = beforeCess(rules, band.above);
  const ceiling = atThreshold.tax - atThreshold.rebate + atThreshold.surcharge + (income - band.above);
  return { tax, rebate, surcharge: Math.max(0, Math.min(raw, ceiling - net)) };
}

/** Annual tax on taxable income (after standard deduction and allowed deductions). See the file header. */
export function annualTax(rules: TaxRuleSet, taxableIncome: number): { tax: number; rebate: number; surcharge: number; cess: number; total: number } {
  const income = Math.max(0, Number.isFinite(taxableIncome) ? taxableIncome : 0);
  const parts = beforeCess(rules, income);
  const tax = rupee(parts.tax);
  const rebate = Math.min(tax, rupee(parts.rebate));
  const surcharge = rupee(parts.surcharge);
  const cess = rupee(((tax - rebate + surcharge) * (rules.cessRate ?? 0)) / 100);
  return { tax, rebate, surcharge, cess, total: tax - rebate + surcharge + cess };
}

/** Taxable income for the year from salary, a previous employer's salary and allowed deductions. */
export function taxableIncomeOf(input: { rules: TaxRuleSet; projectedAnnualGross: number; deductions: number; previousEmployerIncome?: number }): number {
  return Math.max(0, input.projectedAnnualGross + (input.previousEmployerIncome ?? 0) - input.rules.standardDeduction - input.deductions);
}

/**
 * TDS for this month: the year's tax on (gross + previous employer income −
 * standard deduction − deductions), less TDS already deducted this year by us
 * and by the previous employer, spread evenly over the months left including
 * this one. Never negative; rounded to the rupee.
 */
export function monthlyTds(input: {
  rules: TaxRuleSet;
  projectedAnnualGross: number;
  deductions: number;
  previousEmployerIncome?: number;
  previousEmployerTds?: number;
  tdsDeductedSoFar: number;
  monthsRemainingIncludingThis: number;
}): number {
  const { total } = annualTax(input.rules, taxableIncomeOf(input));
  const balance = total - (input.tdsDeductedSoFar ?? 0) - (input.previousEmployerTds ?? 0);
  const months = Math.max(1, Math.floor(input.monthsRemainingIncludingThis || 1));
  return Math.max(0, rupee(balance / months));
}

// ---------- Declarations and year-to-date ----------

export interface DeclarationItem {
  section: string;
  label?: string | null;
  declared: number;
  verified?: number | null;
  documentId?: string | null;
}

export interface PreviousEmployer {
  income: number;
  tds: number;
  employerName?: string | null;
  employerTan?: string | null;
}

export function readItems(json: Prisma.JsonValue | null | undefined): DeclarationItem[] {
  if (!Array.isArray(json)) return [];
  return (json as unknown[]).flatMap((raw) => {
    const item = raw as Partial<DeclarationItem> | null;
    if (!item || typeof item !== "object" || typeof item.section !== "string") return [];
    const declared = Number(item.declared);
    const verified = item.verified == null ? null : Number(item.verified);
    return [{
      section: item.section, label: typeof item.label === "string" ? item.label : null,
      declared: Number.isFinite(declared) ? declared : 0,
      verified: verified != null && Number.isFinite(verified) ? verified : null,
      documentId: typeof item.documentId === "string" ? item.documentId : null,
    }];
  });
}

export function readPreviousEmployer(json: Prisma.JsonValue | null | undefined): PreviousEmployer | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const v = json as Record<string, unknown>;
  const income = Number(v.income ?? 0);
  const tds = Number(v.tds ?? 0);
  return {
    income: Number.isFinite(income) ? income : 0, tds: Number.isFinite(tds) ? tds : 0,
    employerName: typeof v.employerName === "string" ? v.employerName : null,
    employerTan: typeof v.employerTan === "string" ? v.employerTan : null,
  };
}

/** Amounts that count for tax: verified amounts of a VERIFIED declaration, declared amounts of a SUBMITTED one, else none. */
export function countedItems(declaration: { status: string; itemsJson: Prisma.JsonValue } | null): { section: string; amount: number }[] {
  if (!declaration) return [];
  const items = readItems(declaration.itemsJson);
  if (declaration.status === "VERIFIED") return items.map((i) => ({ section: i.section, amount: i.verified ?? 0 }));
  if (declaration.status === "SUBMITTED") return items.map((i) => ({ section: i.section, amount: i.declared }));
  return [];
}

type Line = { code?: unknown; type?: unknown; amount?: unknown };
function linesOf(componentsJson: Prisma.JsonValue): Line[] {
  const lines = (componentsJson as { lines?: unknown } | null)?.lines;
  return Array.isArray(lines) ? (lines as Line[]) : [];
}
function lineAmount(componentsJson: Prisma.JsonValue, code: string): number {
  return linesOf(componentsJson).filter((l) => l?.code === code).reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
}

/** Taxable salary on a payslip: gross earnings less the loss-of-pay deduction line. */
export function payslipTaxableGross(slip: { grossEarnings: Prisma.Decimal | number | string; componentsJson: Prisma.JsonValue }): number {
  return Math.max(0, Number(slip.grossEarnings) - lineAmount(slip.componentsJson, "LOP"));
}
/** TDS deducted on a payslip (its TDS deduction line). */
export function payslipTds(slip: { componentsJson: Prisma.JsonValue }): number {
  return lineAmount(slip.componentsJson, "TDS");
}

/** Payroll statuses whose payslips count as paid salary for tax (completed or approved). */
export const TAX_RUN_STATUSES = ["COMPLETED", "LOCKED"] as const;

/** An employee's payslips of a financial year (completed or approved runs), optionally before a month. */
export async function fyPayslips(tx: Db, companyId: string, employeeId: string, fy: string, beforeMonth?: string) {
  const { startMonth, endMonth } = fyRange(fy);
  return tx.payslip.findMany({
    where: {
      employeeId,
      payrollRun: { companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: endMonth, ...(beforeMonth ? { lt: beforeMonth } : {}) } },
    },
    select: { grossEarnings: true, componentsJson: true, payrollRun: { select: { month: true, status: true } } },
    orderBy: { payrollRun: { month: "asc" } },
  });
}

/**
 * Everything payroll needs for an employee's TDS in `month`: the regime
 * (from a SUBMITTED or VERIFIED declaration; NEW otherwise), the deductions the
 * regime's rule allows (verified amounts when VERIFIED, declared amounts when
 * SUBMITTED, none otherwise), the previous employer's income and TDS from that
 * declaration, and year-to-date taxable gross and TDS from payslips of
 * completed/approved runs of the financial year before `month`.
 *
 * `rules` is null when the regime has no rule (OLD without a published rule):
 * the caller must refuse to compute and show `source`.
 */
export async function employeeTaxContext(tx: Db, companyId: string, employeeId: string, month: string): Promise<{
  regime: TaxRegimeName;
  declarationStatus: string | null;
  deductions: number;
  previousEmployerIncome: number;
  previousEmployerTds: number;
  ytdGross: number;
  ytdTds: number;
  source: string;
  fy: string;
  rules: TaxRuleSet | null;
}> {
  const fy = fyOf(month);
  const declaration = await tx.taxDeclaration.findFirst({
    where: { companyId, employeeId, fy },
    select: { regime: true, status: true, itemsJson: true, previousEmployerJson: true },
  });
  const counts = declaration && (declaration.status === "SUBMITTED" || declaration.status === "VERIFIED");
  const regime: TaxRegimeName = counts ? declaration.regime : "NEW";
  const rules = await taxRulesFor(tx, companyId, fy, regime);
  const deductions = rules ? allowedDeductions(rules, countedItems(declaration)).total : 0;
  const previous = counts ? readPreviousEmployer(declaration.previousEmployerJson) : null;
  const slips = await fyPayslips(tx, companyId, employeeId, fy, month);
  const basis = !declaration ? "no declaration (new regime by default)"
    : declaration.status === "VERIFIED" ? "verified declaration"
      : declaration.status === "SUBMITTED" ? "submitted declaration (not yet verified)"
        : `${declaration.status.toLowerCase()} declaration ignored (new regime by default)`;
  return {
    regime,
    declarationStatus: declaration?.status ?? null,
    deductions,
    previousEmployerIncome: previous?.income ?? 0,
    previousEmployerTds: previous?.tds ?? 0,
    ytdGross: Math.round(slips.reduce((sum, s) => sum + payslipTaxableGross(s), 0) * 100) / 100,
    ytdTds: Math.round(slips.reduce((sum, s) => sum + payslipTds(s), 0) * 100) / 100,
    source: rules ? `${rules.source}; ${basis}` : `${missingRuleMessage(fy, regime)} (${basis})`,
    fy,
    rules,
  };
}
