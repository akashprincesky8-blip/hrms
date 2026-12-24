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
  /**
   * Professional tax deductible u/s 16(iii) in the year: a number = the most
   * allowed, null = not deductible, undefined = the default (see
   * professionalTaxAllowance).
   */
  professionalTaxCap?: number | null;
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
    ...(payload.professionalTaxCap !== undefined ? { professionalTaxCap: payload.professionalTaxCap } : {}),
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

/**
 * Documented company default for the professional tax deduction u/s 16(iii)
 * under the old regime when the published TDS rule does not state one
 * (`professionalTaxCap`): 2,500 a year, the most a state may levy under
 * Article 276(2) of the Constitution. Enter `professionalTaxCap` on the rule
 * to use a different figure. The new regime (section 115BAC) allows no such
 * deduction unless its rule says otherwise.
 */
export const DEFAULT_PT_DEDUCTION_CAP = 2500;

/** Professional tax deductible from salary for the year under a rule. */
export function professionalTaxAllowance(rules: TaxRuleSet, professionalTaxPaid: number): number {
  const cap = rules.professionalTaxCap === undefined ? (rules.regime === "OLD" ? DEFAULT_PT_DEDUCTION_CAP : 0) : rules.professionalTaxCap ?? 0;
  return rupee(Math.min(Math.max(0, Number(professionalTaxPaid) || 0), Math.max(0, cap)));
}

/**
 * Everything that reduces taxable salary besides the standard deduction:
 * the declared/verified items the rule allows, the employee PF contribution
 * deducted by payroll (added to section 80C before the 80C limit, so it only
 * counts where the rule allows 80C) and professional tax u/s 16(iii).
 */
export function salaryDeductions(rules: TaxRuleSet, input: { items: { section: string; amount: number }[]; employeePf?: number; professionalTax?: number }): {
  total: number; bySection: Record<string, number>; professionalTax: number; employeePf: number;
} {
  const employeePf = Math.max(0, Number(input.employeePf) || 0);
  const allowed = allowedDeductions(rules, employeePf > 0 ? [...input.items, { section: "80C", amount: employeePf }] : input.items);
  const professionalTax = professionalTaxAllowance(rules, input.professionalTax ?? 0);
  return { total: allowed.total + professionalTax, bySection: allowed.bySection, professionalTax, employeePf: rupee(employeePf) };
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

type DeclarationRow = { id?: string; regime: TaxRegimeName; status: string; itemsJson: Prisma.JsonValue; previousEmployerJson: Prisma.JsonValue | null };

export interface DeclarationBasis {
  regime: TaxRegimeName;
  /** SUBMITTED or VERIFIED now. */
  counts: boolean;
  items: { section: string; amount: number }[];
  previous: PreviousEmployer | null;
  basis: string;
}

/**
 * Regime and amounts that count for tax.
 *  - SUBMITTED / VERIFIED: the declaration's regime; declared (SUBMITTED) or
 *    verified (VERIFIED) amounts; the previous employer's figures.
 *  - Reopened or sent back after an earlier submission (`lastCounted` is the
 *    regime of the last SUBMITTED or VERIFIED version): that regime is kept,
 *    so a reopen never flips the employee to the new regime mid-year; only
 *    amounts HR verified earlier and that are still on the declaration count;
 *    unverified amounts and previous-employer figures are dropped until it is
 *    submitted again.
 *  - Otherwise (no declaration, or never submitted): the new regime, nothing.
 */
export function declarationBasis(declaration: DeclarationRow | null, lastCounted: TaxRegimeName | null = null): DeclarationBasis {
  if (!declaration) return { regime: "NEW", counts: false, items: [], previous: null, basis: "no declaration (new regime by default)" };
  if (declaration.status === "SUBMITTED" || declaration.status === "VERIFIED") {
    return {
      regime: declaration.regime, counts: true, items: countedItems(declaration), previous: readPreviousEmployer(declaration.previousEmployerJson),
      basis: declaration.status === "VERIFIED" ? "verified declaration" : "submitted declaration (not yet verified)",
    };
  }
  const status = declaration.status.toLowerCase();
  if (lastCounted) {
    const items = readItems(declaration.itemsJson).filter((i) => i.verified != null).map((i) => ({ section: i.section, amount: i.verified ?? 0 }));
    return { regime: lastCounted, counts: false, items, previous: null, basis: `${status} declaration: regime of the last submitted declaration kept (${lastCounted}); only amounts verified earlier count until it is submitted again` };
  }
  return { regime: "NEW", counts: false, items: [], previous: null, basis: `${status} declaration ignored (new regime by default)` };
}

/** Audit actions that record a declaration's regime when it counted. */
const COUNTED_ACTIONS = ["TAX_DECLARATION_SUBMITTED", "TAX_DECLARATION_VERIFIED"];

/**
 * Regime of the last SUBMITTED or VERIFIED version of each declaration, from
 * the declaration audit trail (meta.new.regime of the submit / verify
 * entries). Only declarations that do not count now need it; one query.
 */
export async function lastCountedRegimes(client: Pick<Db, "auditLog">, companyId: string, declarations: (DeclarationRow & { id?: string })[]): Promise<Map<string, TaxRegimeName>> {
  const ids = declarations.filter((d) => d.id && d.status !== "SUBMITTED" && d.status !== "VERIFIED").map((d) => d.id!);
  const out = new Map<string, TaxRegimeName>();
  if (!ids.length) return out;
  const rows = await client.auditLog.findMany({
    where: { companyId, entity: "TaxDeclaration", entityId: { in: ids }, action: { in: COUNTED_ACTIONS } },
    select: { entityId: true, metaJson: true }, orderBy: { createdAt: "desc" },
  });
  for (const row of rows) {
    if (!row.entityId || out.has(row.entityId)) continue;
    const regime = (row.metaJson as { new?: { regime?: unknown } } | null)?.new?.regime;
    if (regime === "OLD" || regime === "NEW") out.set(row.entityId, regime);
  }
  return out;
}

/** declarationBasis for one declaration, reading its audit trail when needed. */
export async function loadDeclarationBasis(client: Pick<Db, "auditLog">, companyId: string, declaration: DeclarationRow | null): Promise<DeclarationBasis> {
  if (!declaration) return declarationBasis(null);
  const last = declaration.id ? (await lastCountedRegimes(client, companyId, [declaration])).get(declaration.id) ?? null : null;
  return declarationBasis(declaration, last);
}

type Line = { code?: unknown; type?: unknown; amount?: unknown };
function linesOf(componentsJson: Prisma.JsonValue): Line[] {
  const lines = (componentsJson as { lines?: unknown } | null)?.lines;
  return Array.isArray(lines) ? (lines as Line[]) : [];
}
function lineAmount(componentsJson: Prisma.JsonValue, code: string): number {
  return linesOf(componentsJson).filter((l) => l?.code === code).reduce((sum, l) => sum + (Number(l.amount) || 0), 0);
}

/**
 * Lines that reduce taxable salary: pay not earned (loss of pay, late-arrival
 * and unpaid gate-pass deductions) and fine refunds (a refund returns pay that
 * was already taxed when the fine was deducted, so it is not salary again).
 */
export const NON_TAXABLE_LINES = ["LOP", "LATE", "GATE", "FINE_REFUND"] as const;

/** Taxable salary on a payslip: gross earnings less the lines in NON_TAXABLE_LINES. */
export function payslipTaxableGross(slip: { grossEarnings: Prisma.Decimal | number | string; componentsJson: Prisma.JsonValue }): number {
  return Math.max(0, Number(slip.grossEarnings) - NON_TAXABLE_LINES.reduce((sum, code) => sum + lineAmount(slip.componentsJson, code), 0));
}
/** Employee PF and professional tax deducted on a payslip (for section 80C and 16(iii)). */
export function payslipPfAndPt(slip: { componentsJson: Prisma.JsonValue }): { pf: number; pt: number } {
  return { pf: lineAmount(slip.componentsJson, "PF"), pt: lineAmount(slip.componentsJson, "PT") };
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
 * Everything payroll needs for an employee's TDS in `month`: the regime and
 * counted amounts (declarationBasis: a SUBMITTED or VERIFIED declaration, or
 * the regime of the last submitted one after a reopen; NEW otherwise), the
 * deductions the regime's rule allows for those items, the previous
 * employer's income and TDS, and year-to-date taxable gross, TDS, employee
 * PF and professional tax from payslips of completed/approved runs of the
 * financial year before `month`.
 *
 * `rules` is null when the regime has no rule (OLD without a published rule):
 * the caller must refuse to compute and show `source`.
 */
export async function employeeTaxContext(tx: Db, companyId: string, employeeId: string, month: string): Promise<{
  regime: TaxRegimeName;
  declarationStatus: string | null;
  deductions: number;
  items: { section: string; amount: number }[];
  previousEmployerIncome: number;
  previousEmployerTds: number;
  ytdGross: number;
  ytdTds: number;
  ytdPf: number;
  ytdPt: number;
  source: string;
  fy: string;
  rules: TaxRuleSet | null;
}> {
  const fy = fyOf(month);
  const declaration = await tx.taxDeclaration.findFirst({
    where: { companyId, employeeId, fy },
    select: { id: true, regime: true, status: true, itemsJson: true, previousEmployerJson: true },
  });
  const basis = await loadDeclarationBasis(tx, companyId, declaration);
  const rules = await taxRulesFor(tx, companyId, fy, basis.regime);
  const deductions = rules ? allowedDeductions(rules, basis.items).total : 0;
  const slips = await fyPayslips(tx, companyId, employeeId, fy, month);
  const sum = (f: (s: (typeof slips)[number]) => number) => Math.round(slips.reduce((total, s) => total + f(s), 0) * 100) / 100;
  return {
    regime: basis.regime,
    declarationStatus: declaration?.status ?? null,
    deductions,
    items: basis.items,
    previousEmployerIncome: basis.previous?.income ?? 0,
    previousEmployerTds: basis.previous?.tds ?? 0,
    ytdGross: sum(payslipTaxableGross),
    ytdTds: sum(payslipTds),
    ytdPf: sum((s) => payslipPfAndPt(s).pf),
    ytdPt: sum((s) => payslipPfAndPt(s).pt),
    source: rules ? `${rules.source}; ${basis.basis}` : `${missingRuleMessage(fy, basis.regime)} (${basis.basis})`,
    fy,
    rules,
  };
}
