import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { monthStart, monthEnd, currentMonth } from "@/lib/utils";

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const month = url.searchParams.get("month") || currentMonth();
  const employeeId = url.searchParams.get("employeeId") || undefined;
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);

  const records = await db.attendanceRecord.findMany({
    where: {
      companyId: session.companyId,
      date: { gte: monthStart(month), lte: monthEnd(month) },
      ...(isApprover ? (employeeId ? { employeeId } : {}) : { employeeId: session.employeeId ?? "" }),
    },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      shiftType: true,
    },
    orderBy: [{ date: "desc" }, { employeeId: "asc" }],
    take: 500,
  });

  return Response.json({ records, month, isApprover });
});
