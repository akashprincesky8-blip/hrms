import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { ApiError } from "@/lib/errors";
import { companyToday } from "@/lib/approvals";
import {
  allowedDeductions, annualTax, fyMonths, fyOf, fyPayslips, fyRange, isFy, missingRuleMessage, payslipTaxableGross,
  payslipTds, taxRulesFor, taxableIncomeOf, type TaxRegimeName, type TaxRuleSet,
} from "@/lib/income-tax";
import { TAX_SECTIONS } from "@/lib/statutory-rules";
import { hiddenFromEmployee } from "@/lib/form16-visibility";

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
  const found = await client.document.findMany({ where: { id: { in: wanted }, employeeId, employee: { companyId }, encrypted: { not: null } }, select: { id: true, category: true } });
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

/**
 * Estimated salary for the year: taxable gross already paid (completed or
 * approved payroll) plus the monthly gross baseline for each month not yet
 * paid from this month (or the joining month) to March.
 */
export async function projectedGross(client: TaxClient, companyId: string, employee: { id: string; baseSalary: Prisma.Decimal | number; dateOfJoining: Date; dateOfLeaving: Date | null }, fy: string, today: Date) {
  const slips = await fyPayslips(client, companyId, employee.id, fy);
  const paid = new Set(slips.map((s) => s.payrollRun.month));
  const from = [iso(today).slice(0, 7), iso(employee.dateOfJoining).slice(0, 7)].sort().at(-1)!;
  const until = employee.dateOfLeaving ? iso(employee.dateOfLeaving).slice(0, 7) : "9999-12";
  const future = fyMonths(fy).filter((m) => !paid.has(m) && m >= from && m <= until);
  const ytdGross = slips.reduce((sum, s) => sum + payslipTaxableGross(s), 0);
  const ytdTds = slips.reduce((sum, s) => sum + payslipTds(s), 0);
  return {
    slips, ytdGross, ytdTds, futureMonths: future.length,
    projectedAnnualGross: Math.round(ytdGross + future.length * Number(employee.baseSalary)),
  };
}

/** Tax under one regime for given amounts; `available: false` when the regime has no rule. */
export function projectRegime(rules: TaxRuleSet | null, regime: TaxRegimeName, fy: string, input: {
  projectedAnnualGross: number; items: { section: string; amount: number }[]; previousEmployerIncome: number; previousEmployerTds: number; tdsSoFar: number;
}): RegimeProjection {
  if (!rules) return { regime, available: false, message: missingRuleMessage(fy, regime) };
  const allowed = allowedDeductions(rules, input.items);
  const taxableIncome = taxableIncomeOf({ rules, projectedAnnualGross: input.projectedAnnualGross, deductions: allowed.total, previousEmployerIncome: input.previousEmployerIncome });
  const tax = annualTax(rules, taxableIncome);
  return {
    regime, available: true, source: rules.source,
    projectedAnnualGross: input.projectedAnnualGross, previousEmployerIncome: input.previousEmployerIncome,
    standardDeduction: rules.standardDeduction, deductions: allowed.total, bySection: allowed.bySection,
    taxableIncome, tax, tdsSoFar: Math.round(input.tdsSoFar + input.previousEmployerTds),
    balance: Math.round(tax.total - input.tdsSoFar - input.previousEmployerTds),
  };
}

/** Rules of both regimes for a year, looked up once. */
export async function bothRegimes(client: TaxClient, companyId: string, fy: string): Promise<Record<TaxRegimeName, TaxRuleSet | null>> {
  const [OLD, NEW] = await Promise.all([taxRulesFor(client, companyId, fy, "OLD"), taxRulesFor(client, companyId, fy, "NEW")]);
  return { OLD, NEW };
}
