import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { monthStart, monthEnd, currentMonth } from "@/lib/utils";

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const month = url.searchParams.get("month") || currentMonth();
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
