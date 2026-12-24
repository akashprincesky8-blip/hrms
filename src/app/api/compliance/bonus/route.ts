import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { companyToday } from "@/lib/approvals";
import { TAX_RUN_STATUSES, fyOf, fyRange, isFy } from "@/lib/income-tax";
import { personName } from "@/lib/notify";
import { allOf, normalizeStateCode, plantEmployeeFilter } from "@/lib/plant-scope";
import { bonusRule, bonusWagesByEmployee, noBonusRule, payslipBonusWages, statutoryBonus, type BonusResult } from "@/lib/settlement-bonus";
import { filingSession } from "../filings/access";

/**
 * Statutory bonus report for an accounting (financial) year: per employee
 * with completed or approved payroll in the year, bonus wages by month and
 * the bonus at the minimum and maximum percentage of the published BONUS
 * rule of the plant's state (else the central rule) in force at the end of
 * the year. Read-only; see src/lib/settlement-bonus.ts for what is not
 * checked. Without a published rule an employee's bonus is not computed.
 *
 * GET ?fy=2026-27 (compliance.filings.manage; plant-restricted users see
 * their plants' employees only).
 */
export const GET = handle(async (req) => {
  const session = await filingSession();
  const { companyId } = session;
  const value = new URL(req.url).searchParams.get("fy");
  if (value && !isFy(value)) return jsonError("Financial year must look like 2026-27");
  const fy = value || fyOf((await companyToday(db, companyId)).toISOString().slice(0, 7));
  const { startMonth, endMonth, endDate } = fyRange(fy);
  const employees = await db.employee.findMany({
    where: allOf(
      { companyId },
      await plantEmployeeFilter(session),
      { payslips: { some: { payrollRun: { companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: endMonth } } } } },
    ),
    select: {
      id: true, employeeCode: true, firstName: true, lastName: true, location: { select: { state: true } },
      payslips: {
        where: { payrollRun: { companyId, status: { in: [...TAX_RUN_STATUSES] }, month: { gte: startMonth, lte: endMonth } } },
        orderBy: { payrollRun: { month: "desc" } }, take: 1,
        // Contracted basic + DA from the latest payslip (full month: no loss-of-pay reduction).
        select: { componentsJson: true },
      },
    },
    orderBy: { employeeCode: "asc" },
    take: 5000,
  });
  const wages = await bonusWagesByEmployee(db, companyId, employees.map((e) => e.id), fy);
  const rules = new Map<string, Awaited<ReturnType<typeof bonusRule>>>();
  const rows: { employee: { id: string; employeeCode: string; name: string; state: string | null }; bonus: BonusResult }[] = [];
  for (const e of employees) {
    const state = e.location?.state ? normalizeStateCode(e.location.state) : null;
    const key = state ?? "";
    if (!rules.has(key)) rules.set(key, await bonusRule(db, companyId, state, endDate));
    const rule = rules.get(key)!;
    const latest = e.payslips[0];
    const monthlyWage = latest ? payslipBonusWages({ paidDays: 1, lopDays: 0, componentsJson: latest.componentsJson }) : 0;
    const bonus = rule ? statutoryBonus(rule.payload, { monthlyWage, months: wages.get(e.id) ?? [], source: rule.source }) : noBonusRule(monthlyWage);
    rows.push({ employee: { id: e.id, employeeCode: e.employeeCode, name: personName(e), state }, bonus });
  }
  return Response.json({
    fy, rows,
    totals: {
      minimum: Math.round(rows.reduce((s, r) => s + (r.bonus.minimum ?? 0), 0) * 100) / 100,
      maximum: Math.round(rows.reduce((s, r) => s + (r.bonus.maximum ?? 0), 0) * 100) / 100,
      notComputed: rows.filter((r) => r.bonus.minimum == null).length,
    },
    note: "Suggestion only: bonus wages are basic and DA from approved payroll, reduced for loss of pay. Minimum days worked, the minimum wage, the allocable surplus and bonus already paid are not checked.",
  }, { headers: { "Cache-Control": "private, no-store" } });
});
