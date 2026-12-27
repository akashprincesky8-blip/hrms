import type { Prisma } from "@prisma/client";
import { isPayrollWorkingDay } from "@/lib/rules";
import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { getCompanySettings, isHoliday } from "@/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone, monthStart, zonedDateTimeToUtc } from "@/lib/utils";
import { visibleAnnouncementsWhere } from "@/lib/audit";
import { teamScope } from "@/lib/workforce";
import { allOf, plantEmployeeFilter } from "@/lib/plant-scope";

export const GET = handle(async () => {
  const session = await requireAuth();
  const settings = await getCompanySettings(session.companyId);
  const dateOnly = dateOnlyInTimeZone(new Date(), settings.timezone);
  const month = monthStart(dateOnly.toISOString().slice(0, 7));
  // ADMIN/HR see the company, a MANAGER their team (themself + direct
  // reports, as for leave/OT approvals), everyone else only themself.
  const isAdmin = ["ADMIN", "HR"].includes(session.role);
  const isManager = session.role === "MANAGER";
  const holidayToday = await isHoliday(session.companyId, dateOnly);
  // A user limited to plants (UserPlantAccess; never ADMIN) counts only those
  // plants, intersected with the team scope. Self-only views are unaffected.
  const plants = isAdmin || isManager ? await plantEmployeeFilter(session) : {};
  const plantLimited = Object.keys(plants).length > 0;
  const people: Prisma.EmployeeWhereInput = isAdmin ? plants : isManager ? allOf(teamScope(session), plants) : { id: session.employeeId ?? "" };
  const ownScope = isAdmin && !plantLimited ? {} : { employee: people };
  // Approvers never see their own requests in the queue (someone else decides them).
  const othersPending: Prisma.EmployeeWhereInput = { companyId: session.companyId, AND: [people, { id: { not: session.employeeId ?? "" } }] };
  const canApprove = isAdmin || isManager;

  const [todayRecords, eligible] = await Promise.all([
    db.attendanceRecord.findMany({
      where: { companyId: session.companyId, date: dateOnly, ...ownScope },
      select: { employeeId: true, status: true },
    }),
    db.employee.findMany({
      where: {
        companyId: session.companyId, status: { in: ["ACTIVE", "ON_LEAVE"] }, dateOfJoining: { lte: dateOnly },
        AND: [{ OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: dateOnly } }] }, people],
      },
      select: { id: true, defaultShift: { select: { graceMinutes:true, workingDays:true, startTime: true, companyId: true } } },
    }),
  ]);
  const presentToday = todayRecords.filter((record) => ["PRESENT", "LATE", "HALF_DAY"].includes(record.status)).length;
  const lateToday = todayRecords.filter((record) => record.status === "LATE").length;
  const onLeaveToday = todayRecords.filter((record) => record.status === "ON_LEAVE").length;
  const explicitAbsent = todayRecords.filter((record) => record.status === "ABSENT").length;
  const recorded = new Set(todayRecords.map((record) => record.employeeId));
  const unrecorded = eligible.filter((employee) => !recorded.has(employee.id));

  // An employee with no punch only counts as absent once their shift (plus
  // the late-arrival grace) has started; before that they are "yet to arrive".
  let missedShift = 0;
  let notStartedToday = 0;
  if (!holidayToday && unrecorded.length) {
    const dayEnd = new Date(dateOnly.getTime() + 86_399_999);
    const [assignments, fallbackShift] = await Promise.all([
      db.shiftAssignment.findMany({
        where: { employeeId: { in: unrecorded.map((e) => e.id) }, startDate: { lte: dayEnd }, OR: [{ endDate: null }, { endDate: { gte: dateOnly } }] },
        orderBy: { startDate: "desc" },
        select: { employeeId: true, shiftType: { select: { graceMinutes:true, workingDays:true, startTime: true, companyId: true } } },
      }),
      db.shiftType.findFirst({ where: { companyId: session.companyId }, orderBy: { code: "asc" }, select: { graceMinutes:true, workingDays:true, startTime: true } }),
    ]);
    const now = Date.now();
    const day = dateOnly.toISOString().slice(0, 10);
    for (const employee of unrecorded) {
      const assigned = assignments.find((a) => a.employeeId === employee.id && a.shiftType.companyId === session.companyId)?.shiftType;
      const shift = assigned ?? (employee.defaultShift?.companyId === session.companyId ? employee.defaultShift : null) ?? fallbackShift;
      if (!isPayrollWorkingDay(dateOnly,settings.weekOffDay,shift?.workingDays ?? 6,false)) continue;
      const startTime = shift?.startTime;
      const start = startTime ? zonedDateTimeToUtc(day, startTime, settings.timezone) : null;
      if (start && now < start.getTime() + (shift?.graceMinutes ?? settings.lateRules.graceMinutes) * 60_000) notStartedToday++;
      else missedShift++;
    }
  }
  const absentToday = explicitAbsent + missedShift;

  const otMonth = await db.overtimeLog.aggregate({
    where: { ...ownScope, companyId: session.companyId, date: { gte: month }, status: { in: ["AUTO_DRAFT", "APPROVED", "PAID"] } },
    _sum: { actualMinutes: true },
  });

  const trendStart = addCalendarDays(dateOnly, -13);
  const trendGroups = await db.attendanceRecord.groupBy({
    by: ["date", "status"],
    where: { ...ownScope, companyId: session.companyId, date: { gte: trendStart, lte: dateOnly } },
    _count: { _all: true },
  });
  const trend: { date: string; presentPct: number; late: number; present: number; total: number }[] = [];
  for (let i = 0; i < 14; i++) {
    const day = addCalendarDays(trendStart, i);
    const groups = trendGroups.filter((group) => group.date.getTime() === day.getTime());
    const total = groups.reduce((sum, group) => sum + group._count._all, 0);
    const present = groups.filter((group) => ["PRESENT", "LATE", "HALF_DAY"].includes(group.status))
      .reduce((sum, group) => sum + group._count._all, 0);
    const late = groups.find((group) => group.status === "LATE")?._count._all ?? 0;
    trend.push({ date: `${day.getUTCDate()}/${day.getUTCMonth() + 1}`, presentPct: total ? Math.round(present / total * 100) : 0, late, present, total });
  }

  const [myToday, pendingRegularizations, pendingLeaves, pendingOt, pendingExtensions, announcements, upcomingHoliday, notifications] = await Promise.all([
    session.employeeId ? db.attendanceRecord.findUnique({
      where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } }, include: { shiftType: true },
    }) : Promise.resolve(null),
    // Regularizations are decided by HR/administrators only.
    isAdmin ? db.regularizationRequest.count({ where: { employee: othersPending, status: "PENDING" } }) : Promise.resolve(0),
    canApprove ? db.leaveRequest.count({ where: { employee: othersPending, status: "PENDING" } }) : Promise.resolve(0),
    canApprove ? db.overtimeLog.count({ where: { companyId: session.companyId, employee: othersPending, status: { in: ["PENDING", "AUTO_DRAFT"] } } }) : Promise.resolve(0),
    canApprove ? db.hourExtensionRequest.count({ where: { companyId: session.companyId, employee: othersPending, status: "PENDING" } }) : Promise.resolve(0),
    db.announcement.findMany({ where: await visibleAnnouncementsWhere(session.companyId, session.employeeId ?? null, session.role), orderBy: { publishedAt: "desc" }, take: 3 }),
    db.holiday.findFirst({ where: { companyId: session.companyId, date: { gte: dateOnly } }, orderBy: { date: "asc" } }),
    db.notification.findMany({ where: { userId: session.sub, isRead: false }, orderBy: { createdAt: "desc" }, take: 5 }),
  ]);

  // Late adjustments are decided by HR/administrators only.
  const pendingLate = isAdmin ? await db.lateAdjustment.count({where:{status:"PENDING",attendance:{companyId:session.companyId, ...(plantLimited ? { employee: plants } : {})}, employeeId:{not:session.employeeId ?? ""}}}) : 0;
  return Response.json({
    today: { presentToday, lateToday, onLeaveToday, absentToday, notStartedToday, isHolidayToday: holidayToday },
    otMonthHours: Math.round(((otMonth._sum.actualMinutes ?? 0) / 60) * 10) / 10,
    trend, myToday, pendingLate, pendingApprovals: pendingLate + pendingRegularizations + pendingLeaves + pendingOt + pendingExtensions, teamScope: isAdmin ? "company" : isManager ? "team" : "self", plantLimited, timezone: settings.timezone,
    announcements, upcomingHoliday, notifications, role: session.role, name: session.name,
    // Logins without an employee record (a tenant's first admin) have no own attendance.
    hasEmployee: !!session.employeeId, company: session.companyName ?? null,
  });
});
