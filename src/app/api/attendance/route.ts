import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { addCalendarDays, currentMonth, dateOnlyInTimeZone, monthEnd, monthStart } from "@/lib/utils";
import { validMonth } from "@/lib/validation";
import { getCompanySettings } from "@/lib/attendance";

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  const employeeId = url.searchParams.get("employeeId") || undefined;
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  if (employeeId && isApprover) {
    const employee = await db.employee.findFirst({ where: { id: employeeId, companyId: session.companyId }, select: { id: true } });
    if (!employee) return jsonError("Employee not found", 404);
  }
  const records = await db.attendanceRecord.findMany({
    where: {
      companyId: session.companyId, date: { gte: monthStart(month), lte: monthEnd(month) },
      ...(isApprover ? (employeeId ? { employeeId } : {}) : { employeeId: session.employeeId ?? "" }),
    },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } }, shiftType: true,
    },
    orderBy: [{ date: "desc" }, { employeeId: "asc" }], take: 500,
  });
  // The month list may contain other employees or a different month. The
  // punch card must always reflect the signed-in employee's company-local day.
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const todayRecord = session.employeeId ? await db.attendanceRecord.findFirst({
    where: { companyId: session.companyId, employeeId: session.employeeId, date: today },
    include: { shiftType: true },
  }) : null;
  const now = new Date();
  const openRecord = session.employeeId ? await db.attendanceRecord.findFirst({
    where: {
      companyId: session.companyId, employeeId: session.employeeId,
      date: { in: [today, addCalendarDays(today, -1)] },
      checkInAt: { not: null, gte: new Date(now.getTime() - 36 * 60 * 60 * 1000) }, checkOutAt: null,
    },
    orderBy: { date: "desc" },
    include: { shiftType: true },
  }) : null;
  return Response.json({ records, month, isApprover, todayRecord, openRecord, today: today.toISOString().slice(0, 10), timezone: settings.timezone });
});
