import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { currentMonth } from "@/lib/utils";
import { parsePagination, paginationMeta, validMonth } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";
import { jsonError } from "@/lib/api";
import { redactForEmployee } from "@/lib/payslip-view";

export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  // Everyone but payroll staff sees only their own payslips, and only once
  // the run is approved: an unapproved calculation is not a payslip yet.
  const approver = session.role === "ADMIN" || session.role === "HR";
  if (!approver && !session.employeeId) return jsonError("No employee record is linked to this login", 403);
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  const page = parsePagination(url, {defaultPageSize: 500, maxPageSize: 1000});
  if (!page) return jsonError("Invalid page or pageSize");
  const runs = approver ? await db.payrollRun.findMany({
    where: { companyId: session.companyId }, orderBy: { month: "desc" },
  }) : [];
  const where = approver
    ? { payrollRun: { companyId: session.companyId, month } }
    : { employeeId: session.employeeId, payrollRun: { companyId: session.companyId, month, status: "LOCKED" as const } };
  const total = await db.payslip.count({where});
  const payslips = await db.payslip.findMany({
    where,
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } },
      payrollRun: { select: { month: true, status: true, processedAt: true } },
    },
    orderBy: [{ netPay: "desc" }, {id: "asc"}], skip: page.skip, take: page.take,
  });
  // An employee sees their own employer contributions, but payroll-internal
  // warnings (statutory rule missing, minimum wage not checked, ...) stay with
  // HR: only warnings meant for the employee are returned (see payslip-view).
  const visible = approver ? payslips : payslips.map((p) => ({ ...p, componentsJson: redactForEmployee(p.componentsJson) }));

  return Response.json({ runs, payslips: visible, month, isApprover: approver, admin: session.role === "ADMIN", userId: session.sub, ...paginationMeta(total,page.page,page.pageSize) });
});
