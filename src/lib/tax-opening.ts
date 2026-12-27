import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { isFy } from "./income-tax";
import { monthSchema } from "./validation";

/**
 * Opening year-to-date figures for TDS ("opening YTD"): salary and tax this
 * company already paid an employee in a financial year before its payroll
 * ran in this system (TaxOpeningBalance), for the months up to and including
 * `throughMonth`. HR enters them (tax.verify) on the TDS register page.
 *
 * Without them, an employee whose payroll starts here mid-year is projected
 * on the remaining months only, so a high earner can show no tax at all.
 * The payroll TDS projection (src/lib/payroll/tax.ts loadRunTax) and the TDS
 * register projection (src/app/api/tax/_shared.ts projectedGrossBatch) add
 * them to the year-to-date taxable salary, TDS, employee PF and professional
 * tax, for runs of months after `throughMonth` only; Form 16 Part B
 * (handlers/form16.ts) and full and final TDS (settlement-tax.ts) count them
 * in the year's totals (countedOpening).
 */

type Client = Pick<Prisma.TransactionClient, "taxOpeningBalance">;

export interface OpeningBalance {
  id: string;
  throughMonth: string;
  salary: number;
  tds: number;
  pf: number;
  pt: number;
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** Opening balances of a financial year by employee id. */
export async function loadOpeningBalances(client: Client, companyId: string, fy: string, employeeIds: string[]): Promise<Map<string, OpeningBalance>> {
  if (!employeeIds.length) return new Map();
  const rows = await client.taxOpeningBalance.findMany({
    where: { companyId, fy, employeeId: { in: employeeIds } },
    select: { id: true, employeeId: true, throughMonth: true, taxableSalary: true, tds: true, employeePf: true, professionalTax: true },
  });
  return new Map(rows.map((row) => [row.employeeId, {
    id: row.id, throughMonth: row.throughMonth,
    salary: r2(Number(row.taxableSalary)), tds: r2(Number(row.tds)), pf: r2(Number(row.employeePf)), pt: r2(Number(row.professionalTax)),
  }]));
}

/** The opening balance counts for a run or projection of `month` only when it covers earlier months. */
export function openingFor(balance: OpeningBalance | undefined, month: string): OpeningBalance | null {
  return balance && balance.throughMonth < month ? balance : null;
}

/**
 * One employee's opening balance for a figure of the whole year (Form 16
 * Part B, full and final TDS), given the months of their payslips counted:
 * left out (null) when payroll here already covers one of its months, as the
 * pay would count twice (the opening API refuses such a balance).
 */
export async function countedOpening(client: Client, companyId: string, fy: string, employeeId: string, slipMonths: string[]): Promise<OpeningBalance | null> {
  const balance = (await loadOpeningBalances(client, companyId, fy, [employeeId])).get(employeeId);
  return balance && !slipMonths.some((month) => month <= balance.throughMonth) ? balance : null;
}

const amount = (label: string) => z.number({ error: `Enter ${label} (0 if none)` }).min(0, `${label[0].toUpperCase()}${label.slice(1)} cannot be negative`).max(1_000_000_000, `${label[0].toUpperCase()}${label.slice(1)} is too large`).multipleOf(0.01, `${label[0].toUpperCase()}${label.slice(1)} can have at most 2 decimals`);

export const openingInputSchema = z.object({
  employeeCode: z.string({ error: "Enter the employee code" }).trim().min(1, "Enter the employee code").max(40),
  fy: z.string({ error: "Choose the financial year" }).refine(isFy, "Financial year must look like 2026-27"),
  throughMonth: monthSchema,
  taxableSalary: amount("the taxable salary paid"),
  tds: amount("the TDS deducted"),
  employeePf: amount("the employee PF deducted").optional(),
  professionalTax: amount("the professional tax deducted").optional(),
  note: z.string().trim().max(500, "The note can have at most 500 characters").nullable().optional(),
});
export type OpeningInput = z.infer<typeof openingInputSchema>;
