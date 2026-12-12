import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { currentMonth } from "@/lib/utils";
import { parsePagination, paginationMeta, validMonth } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";
import { jsonError } from "@/lib/api";

export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  const page = parsePagination(url, {defaultPageSize: 500, maxPageSize: 1000});
  if (!page) return jsonError("Invalid page or pageSize");
  const runs = await db.payrollRun.findMany({
    where: { companyId: session.companyId }, orderBy: { month: "desc" },
  });
  const where = { payrollRun: { companyId: session.companyId, month } };
  const total = await db.payslip.count({where});
  const payslips = await db.payslip.findMany({
    where,
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true, department: { select: { name: true } } } },
      payrollRun: { select: { month: true, status: true, processedAt: true } },
    },
    orderBy: [{ netPay: "desc" }, {id: "asc"}], skip: page.skip, take: page.take,
  });

  return Response.json({ runs, payslips, month, isApprover: true, admin: session.role === "ADMIN", userId: session.sub, ...paginationMeta(total,page.page,page.pageSize) });
});
