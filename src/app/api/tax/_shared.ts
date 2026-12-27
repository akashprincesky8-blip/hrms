import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ApiError } from "@/lib/errors";
import { companyToday } from "@/lib/approvals";
import {
  TAX_RUN_STATUSES, annualTax, fyMonths, fyOf, fyRange, isFy, missingRuleMessage, payslipPfAndPt, payslipTaxableGross,
  payslipTds, salaryDeductions, taxRulesFor, taxableIncomeOf, type TaxRegimeName, type TaxRuleSet,
} from "@/lib/income-tax";
import { compensation } from "@/lib/payroll-inputs";
import { paidSettlementTax, settlementTotals } from "@/lib/settlement-tax";
import { TAX_SECTIONS } from "@/lib/statutory-rules";
import { hiddenFromEmployee } from "@/lib/form16-visibility";
import { loadOpeningBalances, type OpeningBalance } from "@/lib/tax-opening";

/**
 * Helpers shared by the tax APIs (declarations, TDS register, Form 16).
 * Not a route: Next.js only serves files named route.ts.
 */

type Db = Prisma.TransactionClient;
export type TaxClient = Db | typeof import("@/lib/db").db;

export const iso = (d: Date) => d.toISOString().slice(0, 10);

/** "ABCDE1234F" -> "XXXXXX234F": enough to tell people apart in lists. */
export function maskPan(pan: string | null | undefined): string | null {
  if (!pan) return null;
  const p = pan.trim().toUpperCase();
  return p.length <= 4 ? "X".repeat(p.length) : "X".repeat(p.length - 4) + p.slice(-4);
}

/** The requested financial year, or the company's current one. */
export async function resolveFy(client: TaxClient, companyId: string, value: string | null | undefined): Promise<{ fy: string; today: Date; current: string }> {
  const today = await companyToday(client, companyId);
  const current = fyOf(iso(today).slice(0, 7));
  if (value && !isFy(value)) throw new ApiError(400, "Financial year must look like 2026-27");
  return { fy: value || current, today, current };
}

/** Financial year before or after `fy` by `delta` years. */
export function shiftFy(fy: string, delta: number): string {
  const start = Number(fy.slice(0, 4)) + delta;
  return `${start}-${String((start + 1) % 100).padStart(2, "0")}`;
}

export function fyEnded(fy: string, today: Date): boolean {
  return today.getTime() > fyRange(fy).endDate.getTime();
}

const amount = z.number({ error: "Enter an amount" }).min(0, "Amounts cannot be negative").max(1_000_000_000, "Amount is too large");
export const itemSchema = z.object({
  section: z.enum(TAX_SECTIONS, { error: "Choose a section" }),
  label: z.string().trim().max(120, "Description is too long").nullable().optional(),
  declared: amount,
  documentId: z.string().trim().min(1).max(64).nullable().optional(),
});
export const previousEmployerSchema = z.object({
  income: amount,
  tds: amount,
  employerName: z.string().trim().max(200).nullable().optional(),
  employerTan: z.string().trim().toUpperCase().regex(/^[A-Z]{4}\d{5}[A-Z]$/, "TAN must look like ABCD12345E").nullable().optional().or(z.literal("").transform(() => null)),
}).nullable().optional();

/** Proof documents must be the employee's own uploads in this company. */
export async function assertOwnDocuments(client: TaxClient, companyId: string, employeeId: string, ids: (string | null | undefined)[]) {
  const wanted = [...new Set(ids.filter((v): v is string => !!v))];
  if (!wanted.length) return;
  const found = await client.document.findMany({ where: { id: { in: wanted }, companyId, ownerKind: "EMPLOYEE", employeeId, employee: { companyId }, encrypted: { not: null } }, select: { id: true, category: true } });
  // An unreleased Form 16 Part A must not even be confirmed to exist, so it reads as "not found".
  const hidden = await hiddenFromEmployee(client, found);
  if (found.length !== wanted.length || hidden.size) throw new ApiError(400, "A proof document was not found among this employee's documents");
}

export interface RegimeProjection {
  regime: TaxRegimeName;
  available: boolean;
  message?: string;
  source?: string;
  projectedAnnualGross?: number;
  previousEmployerIncome?: number;
  standardDeduction?: number;
  deductions?: number;
  bySection?: Record<string, number>;
  taxableIncome?: number;
  tax?: ReturnType<typeof annualTax>;
  tdsSoFar?: number;
  balance?: number;
}

/** "YYYY-MM" moved by n months. */
function monthAfter(month: string, n: number) {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

type ProjectionEmployee = { id: string; baseSalary: Prisma.Decimal | number; dateOfJoining: Date; dateOfLeaving: Date | null };

/**
 * Contracted monthly gross on `on`, as payroll pays it (compensation()): the
 * latest basic revision effective on or before the day, else the assigned
 * salary's basic, else Employee.baseSalary, plus the structure's earnings.
 * Falls back to the basic alone when the structure cannot be read.
 */
async function monthlyGrossOf(client: TaxClient, employeeIds: string[], on: Date, base: Map<string, number>): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!employeeIds.length) return out;
  const [salaries, revisions] = await Promise.all([
    client.employeeSalary.findMany({ where: { employeeId: { in: employeeIds } }, select: { employeeId: true, basicAmount: true, effectiveFrom: true, structure: { select: { componentsJson: true } } } }),
    client.salaryRevision.findMany({ where: { employeeId: { in: employeeIds }, effectiveFrom: { lte: on } }, orderBy: { effectiveFrom: "desc" }, select: { employeeId: true, basicAmount: true } }),
  ]);
  const salaryOf = new Map(salaries.map((s) => [s.employeeId, s]));
  const revisionOf = new Map<string, number>();
  for (const r of revisions) if (!revisionOf.has(r.employeeId)) revisionOf.set(r.employeeId, Number(r.basicAmount));
  for (const id of employeeIds) {
    const salary = salaryOf.get(id);
    const basic = revisionOf.get(id) ?? (salary ? Number(salary.basicAmount) : base.get(id) ?? 0);
    try {
      out.set(id, compensation(basic, salary ? salary.structure.componentsJson : []).gross);
    } catch {
      out.set(id, basic);
    }
  }
  return out;
}

/**
 * Estimated salary for the year, for many employees with a fixed number of
 * queries: taxable gross already paid (completed or approved payroll, plus
 * paid full and final settlements of the year) plus the contracted monthly
 * gross for each month not yet paid, from the month after the last one paid
 * or covered by the opening YTD (with neither, from last month: its payroll
 * is usually run early in this one), never before the joining month, to March
 * or the leaving month. So last month counts before its payroll is run. An
 * opening YTD (src/lib/tax-opening.ts) adds what was paid before payroll ran
 * here, and its months are not projected.
 */
export async function projectedGrossBatch(client: TaxClient, companyId: string, employees: ProjectionEmployee[], fy: string, today: Date) {
  const { startMonth, endMonth } = fyRange(fy);
  const ids = employees.map((e) => e.id);
  const [slips, monthly, settlements, openings] = await Promise.all([
    ids.length
      ? client.payslip.findMany({
          where: { employeeId: { in: ids }, payrollRun: { companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: endMonth } } },
          select: { employeeId: true, grossEarnings: true, componentsJson: true, payrollRun: { select: { month: true, status: true } } },
          orderBy: { payrollRun: { month: "asc" } },
        })
      : Promise.resolve([]),
    monthlyGrossOf(client, ids, today, new Map(employees.map((e) => [e.id, Number(e.baseSalary)]))),
    paidSettlementTax(client, companyId, ids, fy),
    loadOpeningBalances(client, companyId, fy, ids),
  ]);
  const slipsOf = new Map<string, typeof slips>();
  for (const slip of slips) {
    const list = slipsOf.get(slip.employeeId) ?? [];
    list.push(slip);
    slipsOf.set(slip.employeeId, list);
  }
  const out = new Map<string, {
    slips: typeof slips; ytdGross: number; ytdTds: number; futureMonths: number; monthlyGross: number; projectedAnnualGross: number;
    /** Employee PF and professional tax: deducted so far plus the latest payslip's amounts for each month still to pay. */
    projectedPf: number; projectedPt: number;
    settlement: ReturnType<typeof settlementTotals>;
    /** Opening YTD entered by HR (already inside ytdGross, ytdTds and the PF / PT projection). */
    opening: OpeningBalance | null;
  }>();
  for (const employee of employees) {
    const own = slipsOf.get(employee.id) ?? [];
    const paid = new Set(own.map((s) => s.payrollRun.month));
    // Left out when it overlaps payroll calculated here (as payroll's TDS does, loadRunTax).
    const entered = openings.get(employee.id) ?? null;
    const opening = entered && !own.some((s) => s.payrollRun.month <= entered.throughMonth) ? entered : null;
    const thisMonth = iso(today).slice(0, 7);
    const lastCovered = [own.at(-1)?.payrollRun.month, opening?.throughMonth].filter((m): m is string => !!m).sort().at(-1);
    const start = [lastCovered ? monthAfter(lastCovered, 1) : monthAfter(thisMonth, -1), thisMonth].sort()[0];
    const from = [start, iso(employee.dateOfJoining).slice(0, 7)].sort().at(-1)!;
    const until = employee.dateOfLeaving ? iso(employee.dateOfLeaving).slice(0, 7) : "9999-12";
    const future = fyMonths(fy).filter((m) => !paid.has(m) && m >= from && m <= until && (!opening || m > opening.throughMonth));
    const settlement = settlementTotals(settlements.get(employee.id));
    const ytdGross = own.reduce((sum, s) => sum + payslipTaxableGross(s), 0) + settlement.taxable + (opening?.salary ?? 0);
    const ytdTds = own.reduce((sum, s) => sum + payslipTds(s), 0) + settlement.tds + (opening?.tds ?? 0);
    const monthlyGross = monthly.get(employee.id) ?? Number(employee.baseSalary);
    const last = own.length ? payslipPfAndPt(own[own.length - 1]) : { pf: 0, pt: 0 };
    const projectedPf = own.reduce((sum, s) => sum + payslipPfAndPt(s).pf, 0) + last.pf * future.length + (opening?.pf ?? 0);
    const projectedPt = own.reduce((sum, s) => sum + payslipPfAndPt(s).pt, 0) + last.pt * future.length + (opening?.pt ?? 0);
    out.set(employee.id, {
      slips: own, ytdGross, ytdTds, futureMonths: future.length, monthlyGross, projectedPf, projectedPt,
      projectedAnnualGross: Math.round(ytdGross + future.length * monthlyGross),
      settlement, opening,
    });
  }
  return out;
}

/** projectedGrossBatch for one employee. */
export async function projectedGross(client: TaxClient, companyId: string, employee: ProjectionEmployee, fy: string, today: Date) {
  return (await projectedGrossBatch(client, companyId, [employee], fy, today)).get(employee.id)!;
}

/** Tax under one regime for given amounts; `available: false` when the regime has no rule. */
export function projectRegime(rules: TaxRuleSet | null, regime: TaxRegimeName, fy: string, input: {
  projectedAnnualGross: number; items: { section: string; amount: number }[]; previousEmployerIncome: number; previousEmployerTds: number; tdsSoFar: number;
  /** Employee PF (section 80C) and professional tax (16(iii)) for the year, where the rule allows them. */
  employeePf?: number; professionalTax?: number;
}): RegimeProjection {
  if (!rules) return { regime, available: false, message: missingRuleMessage(fy, regime) };
  const allowed = salaryDeductions(rules, { items: input.items, employeePf: input.employeePf, professionalTax: input.professionalTax });
  const taxableIncome = taxableIncomeOf({ rules, projectedAnnualGross: input.projectedAnnualGross, deductions: allowed.total, previousEmployerIncome: input.previousEmployerIncome });
  const tax = annualTax(rules, taxableIncome);
  return {
    regime, available: true, source: rules.source,
    projectedAnnualGross: input.projectedAnnualGross, previousEmployerIncome: input.previousEmployerIncome,
    standardDeduction: rules.standardDeduction, deductions: allowed.total,
    bySection: { ...allowed.bySection, ...(allowed.professionalTax ? { "16(iii)": allowed.professionalTax } : {}) },
    taxableIncome, tax, tdsSoFar: Math.round(input.tdsSoFar + input.previousEmployerTds),
    balance: Math.round(tax.total - input.tdsSoFar - input.previousEmployerTds),
  };
}

/** Rules of both regimes for a year, looked up once. */
export async function bothRegimes(client: TaxClient, companyId: string, fy: string): Promise<Record<TaxRegimeName, TaxRuleSet | null>> {
  const [OLD, NEW] = await Promise.all([taxRulesFor(client, companyId, fy, "OLD"), taxRulesFor(client, companyId, fy, "NEW")]);
  return { OLD, NEW };
}
