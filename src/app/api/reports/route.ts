import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { monthStart, monthEnd, currentMonth } from "@/lib/utils";
import { aggregateLateMonth } from "@/lib/rules";

/**
 * GET /api/reports?month=YYYY-MM&type=attendance|late|overtime
 * Per-employee monthly summaries used by the Reports page and CSV export.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const url = new URL(req.url);
  const month = url.searchParams.get("month") || currentMonth();
  const type = url.searchParams.get("type") || "attendance";

  const settings = await getCompanySettings(session.companyId);
  const employees = await db.employee.findMany({
    where: { companyId: session.companyId, status: "ACTIVE" },
    include: { department: { select: { name: true } } },
    orderBy: { employeeCode: "asc" },
  });

  const rows = [];
  for (const emp of employees) {
    const records = await db.attendanceRecord.findMany({
      where: { employeeId: emp.id, date: { gte: monthStart(month), lte: monthEnd(month) } },
      select: { status: true, lateMinutes: true, workedMinutes: true, otMinutes: true, date: true },
    });
    const present = records.filter((r) => ["PRESENT", "LATE", "HALF_DAY"].includes(r.status)).length;
    const absent = records.filter((r) => r.status === "ABSENT").length;
    const onLeave = records.filter((r) => r.status === "ON_LEAVE").length;
    const halfDays = records.filter((r) => r.status === "HALF_DAY").length;
    const workedMinutes = records.reduce((a, r) => a + r.workedMinutes, 0);
    const otMinutes = records.reduce((a, r) => a + r.otMinutes, 0);

    if (type === "late") {
      const effective = records.map((r) => Math.max(0, r.lateMinutes - settings.lateRules.graceMinutes));
      const summary = aggregateLateMonth(effective, settings.lateRules, 0);
      rows.push({
        employeeCode: emp.employeeCode,
        name: `${emp.firstName} ${emp.lastName}`,
        department: emp.department?.name,
        lateMarks: summary.lateMarks,
        totalLateMinutes: summary.totalLateMinutes,
        halfDayTriggered: summary.halfDayTriggered,
        escalation: summary.escalation,
      });
    } else if (type === "overtime") {
      const logs = await db.overtimeLog.findMany({
        where: { employeeId: emp.id, date: { gte: monthStart(month), lte: monthEnd(month) } },
        select: { otType: true, actualMinutes: true, status: true },
      });
      const byType: Record<string, number> = {};
      for (const l of logs) byType[l.otType] = (byType[l.otType] || 0) + l.actualMinutes;
      rows.push({
        employeeCode: emp.employeeCode,
        name: `${emp.firstName} ${emp.lastName}`,
        department: emp.department?.name,
        totalOtMinutes: otMinutes,
        approvedOtMinutes: logs.filter((l) => ["APPROVED", "PAID", "AUTO_DRAFT"].includes(l.status)).reduce((a, l) => a + l.actualMinutes, 0),
        byType,
      });
    } else {
      rows.push({
        employeeCode: emp.employeeCode,
        name: `${emp.firstName} ${emp.lastName}`,
        department: emp.department?.name,
        present,
        absent,
        onLeave,
        halfDays,
        lateMarks: records.filter((r) => r.status === "LATE").length,
        otHours: Math.round((otMinutes / 60) * 10) / 10,
        totalWorkedHours: Math.round((workedMinutes / 60) * 10) / 10,
      });
    }
  }

  return Response.json({ month, type, rows });
});
