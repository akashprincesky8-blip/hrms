import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { currentMonth } from "@/lib/utils";
import { validMonth } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";
import { jsonError } from "@/lib/api";

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  // Salary data is ADMIN/HR only: managers must not see every employee's
  // net pay and components. The UI uses this flag for the run/export controls,
  // which the POST /run route already restricts to ADMIN/HR.
  const isApprover = ["ADMIN", "HR"].includes(session.role);

  const allRuns = await db.payrollRun.findMany({
    where: { companyId: session.companyId },
    orderBy: { month: "desc" },
  });
  // Employees get run months/status only — totalsJson carries company-wide
  // gross/net payroll figures.
  const runs = isApprover ? allRuns : allRuns.map(({ totalsJson: _totals, ...rest }) => { void _totals; return rest; });

  const payslips = await db.payslip.findMany({
    where: {
      payrollRun: { companyId: session.companyId, month },
      ...(isApprover ? {} : { employeeId: session.employeeId ?? "" }),
    },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } },
      payrollRun: { select: { month: true, status: true, processedAt: true } },
    },
    orderBy: { netPay: "desc" },
    take: 1000,
  });

  return Response.json({ runs, payslips, month, isApprover });
});
