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
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);

  const runs = await db.payrollRun.findMany({
    where: { companyId: session.companyId },
    orderBy: { month: "desc" },
  });

  const payslips = await db.payslip.findMany({
    where: {
      payrollRun: { companyId: session.companyId, month },
      ...(isApprover ? {} : { employeeId: session.employeeId ?? "" }),
    },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } },
      payrollRun: { select: { month: true, status: true } },
    },
    orderBy: { netPay: "desc" },
  });

  return Response.json({ runs, payslips, month, isApprover });
});
