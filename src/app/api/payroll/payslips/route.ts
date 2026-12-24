import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { currentMonth } from "@/lib/utils";
import { parsePagination, paginationMeta, validMonth } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";
import { jsonError } from "@/lib/api";
import { redactForEmployee } from "@/lib/payslip-view";
import { permissionScope, requirePermission, scopeAtLeast } from "@/lib/permissions";
import { allOf, approverEmployeeWhere, scopedEmployeeWhere } from "@/lib/plant-scope";

/** Run totals the payroll page shows; settingsSnapshot and other internals stay out of the list. */
const TOTAL_KEYS = ["employees", "totalGross", "totalNet", "totalOtPay", "warningCount", "calculationVersion", "error", "advanceDuesDeferred", "belowMinimumWage"] as const;

function slimTotals(totals: Prisma.JsonValue, withWarnings: boolean): Record<string, unknown> | null {
  if (!totals || typeof totals !== "object" || Array.isArray(totals)) return null;
  const source = totals as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of TOTAL_KEYS) if (key in source) out[key] = source[key];
  if (withWarnings && "warnings" in source) out.warnings = source.warnings;
  return out;
}

/** A list row does not carry the calculation inputs (componentsJson.inputs): they are payroll-internal and large. */
function withoutInputs(components: Prisma.JsonValue): Prisma.JsonValue {
  if (!components || typeof components !== "object" || Array.isArray(components) || !("inputs" in components)) return components;
  const rest = { ...(components as Record<string, Prisma.JsonValue>) };
  delete rest.inputs;
  return rest;
}

/**
 * Payslips of a month.
 *
 * payroll.payslips.view decides what a user sees (defaults: ADMIN and HR the
 * company, MANAGER and EMPLOYEE their own). A PLANT/COMPANY scope together
 * with employees.pay.view is the payroll view: every run status, the run
 * list and HR warnings, narrowed to the user's plants (approverEmployeeWhere).
 * A TEAM scope (with employees.pay.view) sees the team's approved payslips;
 * everyone else only their own approved payslips, with HR-only warnings
 * removed. Default page size 50.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "payroll.payslips.view");
  const payView = await permissionScope(session, "employees.pay.view");
  const wide = payView !== "NONE" && scopeAtLeast(scope, "TEAM");
  // Payroll staff see unapproved calculations; others only approved payslips.
  const approver = wide && scopeAtLeast(scope, "PLANT");
  if (!wide && !session.employeeId) return jsonError("No employee record is linked to this login", 403);
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  const page = parsePagination(url, { defaultPageSize: 50, maxPageSize: 1000 });
  if (!page) return jsonError("Invalid page or pageSize");
  // The run list is sent with the first page only (the page reads it from there).
  const runs = approver && page.page === 1 ? (await db.payrollRun.findMany({
    where: { companyId: session.companyId }, orderBy: { month: "desc" }, take: 24,
    select: { id: true, month: true, status: true, processedById: true, processedAt: true, approvedAt: true, paidAt: true, bankLedger: true, totalsJson: true },
  })).map((run) => ({ ...run, totalsJson: slimTotals(run.totalsJson, run.month === month) })) : [];
  const employee: Prisma.EmployeeWhereInput = wide
    ? allOf({ companyId: session.companyId }, await scopedEmployeeWhere(session, scope), await approverEmployeeWhere(session))
    : { id: session.employeeId!, companyId: session.companyId };
  const where: Prisma.PayslipWhereInput = {
    employee,
    payrollRun: { companyId: session.companyId, month, ...(approver ? {} : { status: "LOCKED" as const }) },
  };
  const total = await db.payslip.count({ where });
  const payslips = await db.payslip.findMany({
    where,
    select: {
      id: true, employeeId: true, workedDays: true, paidDays: true, lopDays: true, grossEarnings: true, otPay: true, lateDeduction: true,
      totalDeductions: true, netPay: true, componentsJson: true,
      employee: { select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } },
      payrollRun: { select: { month: true, status: true, processedAt: true } },
    },
    orderBy: [{ netPay: "desc" }, { id: "asc" }], skip: page.skip, take: page.take,
  });
  // An employee sees their own employer contributions, but payroll-internal
  // warnings (statutory rule missing, minimum wage not checked, ...) stay with
  // HR: only warnings meant for the employee are returned (see payslip-view).
  const visible = payslips.map((p) => ({ ...p, componentsJson: approver ? withoutInputs(p.componentsJson) : redactForEmployee(withoutInputs(p.componentsJson)) }));
  const [approve, pay] = approver ? await Promise.all([permissionScope(session, "payroll.approve"), permissionScope(session, "payroll.pay")]) : ["NONE", "NONE"];
  const canApprove = approve === "COMPANY", canPay = pay === "COMPANY";

  return Response.json({
    runs, payslips: visible, month, isApprover: approver,
    // `admin`: may approve or record payment (kept for older clients); see canApprove / canPay.
    admin: canApprove || canPay, canApprove, canPay, userId: session.sub,
    ...paginationMeta(total, page.page, page.pageSize),
  });
});
