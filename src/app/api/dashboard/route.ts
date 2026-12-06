import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { isHoliday } from "@/lib/attendance";

export const GET = handle(async () => {
  const session = await requireAuth();
  const now = new Date();
  const dateOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);

  // Today's snapshot (company-wide for approvers, personal for employees)
  const todayWhere = isApprover
    ? { companyId: session.companyId, date: dateOnly }
    : { employeeId: session.employeeId ?? "", date: dateOnly };
  const todayRecords = await db.attendanceRecord.findMany({ where: todayWhere, select: { status: true } });

  const presentToday = todayRecords.filter((r) => ["PRESENT", "LATE", "HALF_DAY"].includes(r.status)).length;
  const lateToday = todayRecords.filter((r) => r.status === "LATE").length;
  const onLeaveToday = todayRecords.filter((r) => r.status === "ON_LEAVE").length;
  const absentToday = todayRecords.filter((r) => r.status === "ABSENT").length;

  // OT hours this month
  const otMonth = await db.overtimeLog.aggregate({
    where: {
      companyId: session.companyId,
      date: { gte: monthStart },
      status: { in: ["AUTO_DRAFT", "APPROVED", "PAID"] as never },
    },
    _sum: { actualMinutes: true },
  });

  // 14-day trend: present % and late count
  const trendStart = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 13);
  const trendRecords = await db.attendanceRecord.findMany({
    where: { companyId: session.companyId, date: { gte: trendStart, lte: dateOnly } },
    select: { date: true, status: true },
  });
  const trend: { date: string; presentPct: number; late: number }[] = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 13 + i);
    const dayRecords = trendRecords.filter((r) => r.date.toDateString() === d.toDateString());
    const total = dayRecords.length;
    const present = dayRecords.filter((r) => ["PRESENT", "LATE", "HALF_DAY"].includes(r.status)).length;
    trend.push({
      date: `${d.getDate()}/${d.getMonth() + 1}`,
      presentPct: total > 0 ? Math.round((present / total) * 100) : 0,
      late: dayRecords.filter((r) => r.status === "LATE").length,
    });
  }

  // My today record
  const myToday = session.employeeId
    ? await db.attendanceRecord.findUnique({
        where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
        include: { shiftType: true },
      })
    : null;

  // Pending approvals for this user's role
  const pendingApprovals = isApprover
    ? (await db.regularizationRequest.count({ where: { employee: { companyId: session.companyId }, status: "PENDING" } })) +
      (await db.leaveRequest.count({ where: { employee: { companyId: session.companyId }, status: "PENDING" } })) +
      (await db.overtimeLog.count({ where: { companyId: session.companyId, status: { in: ["PENDING"] as never } } }))
    : 0;

  const announcements = await db.announcement.findMany({
    where: { companyId: session.companyId },
    orderBy: { publishedAt: "desc" },
    take: 3,
  });

  const upcomingHoliday = await db.holiday.findFirst({
    where: { companyId: session.companyId, date: { gte: dateOnly } },
    orderBy: { date: "asc" },
  });

  const isHolidayToday = await isHoliday(session.companyId, dateOnly);

  return Response.json({
    today: { presentToday, lateToday, onLeaveToday, absentToday, isHolidayToday },
    otMonthHours: Math.round(((otMonth._sum.actualMinutes ?? 0) / 60) * 10) / 10,
    trend,
    myToday,
    pendingApprovals,
    announcements,
    upcomingHoliday,
    role: session.role,
    name: session.name,
  });
});
