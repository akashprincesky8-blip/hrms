import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getCompanySettings } from "@/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone, monthEnd, monthStart } from "@/lib/utils";
import { remainingLate } from "@/lib/payroll-inputs";
import { aggregateLateMonth, isPayrollWorkingDay } from "@/lib/rules";

export type ReportType = "attendance" | "late" | "overtime";

export async function buildReportRows(companyId: string, month: string, type: ReportType, scope: Prisma.EmployeeWhereInput = {}): Promise<Record<string, unknown>[]> {
  const settings = await getCompanySettings(companyId);
  const start = monthStart(month);
  const end = monthEnd(month);
  const lastDay = new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth(), end.getUTCDate()));
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  // Today is still in progress: a day without a punch only counts as absent
  // once it is over (explicit ABSENT records for today still count).
  const yesterday = addCalendarDays(today, -1);
  const cutoff = lastDay < yesterday ? lastDay : yesterday;

  const [employees, attendance, logs, holidays] = await Promise.all([
    db.employee.findMany({
      where: { companyId, AND: scope, dateOfJoining: { lte: end }, OR: [{ dateOfLeaving: null }, { dateOfLeaving: { gte: start } }] },
      include: { shiftAssignments: {where:{startDate:{lte:end},OR:[{endDate:null},{endDate:{gte:start}}]},orderBy:{startDate:"desc"},include:{shiftType:{select:{workingDays:true}}}}, department: { select: { name: true } }, defaultShift: { select: { workingDays: true } } },
      orderBy: { employeeCode: "asc" },
    }),
    db.attendanceRecord.findMany({
      where: { companyId, date: { gte: start, lte: end } },
      select: { employeeId: true, status: true, adjustedMinutes: true, appliedGraceMinutes: true, lateMinutes: true, workedMinutes: true, otMinutes: true, date: true, shiftType: { select: { graceMinutes: true } } },
    }),
    type === "overtime" ? db.overtimeLog.findMany({
      where: { companyId, date: { gte: start, lte: end } },
      select: { employeeId: true, otType: true, actualMinutes: true, status: true },
    }) : Promise.resolve([]),
    db.holiday.findMany({ where: { companyId, date: { gte: start, lte: end } }, select: { date: true, isPaid: true } }),
  ]);
  // Same grace as payroll (src/lib/attendance.ts): the shift's own grace
  // when the record has a shift, else the company late-rule grace.
  const lateAfterGrace = (record: typeof attendance[number]) => ["WEEK_OFF", "HOLIDAY"].includes(record.status) ? 0 : remainingLate(record, settings.lateRules.graceMinutes);
  const attendanceByEmployee = new Map<string, typeof attendance>();
  for (const record of attendance) {
    const list = attendanceByEmployee.get(record.employeeId) ?? [];
    list.push(record); attendanceByEmployee.set(record.employeeId, list);
  }
  const logsByEmployee = new Map<string, typeof logs>();
  for (const log of logs) {
    const list = logsByEmployee.get(log.employeeId) ?? [];
    list.push(log); logsByEmployee.set(log.employeeId, list);
  }
  const holidaySet = new Set(holidays.filter((holiday) => holiday.isPaid).map((holiday) => holiday.date.toISOString().slice(0, 10)));
  const rows: Record<string, unknown>[] = [];

  for (const employee of employees) {
    const records = attendanceByEmployee.get(employee.id) ?? [];
    const recordDates = new Set(records.map((record) => record.date.toISOString().slice(0, 10)));
    let missingWorkingDays = 0;
    for (let day = start; day <= cutoff; day = addCalendarDays(day, 1)) {
      if (day < new Date(Date.UTC(employee.dateOfJoining.getUTCFullYear(), employee.dateOfJoining.getUTCMonth(), employee.dateOfJoining.getUTCDate()))) continue;
      if (employee.dateOfLeaving && day > employee.dateOfLeaving) continue;
      const key = day.toISOString().slice(0, 10);
      const shift = employee.shiftAssignments.find(a=>a.startDate<=day && (!a.endDate || a.endDate>=day))?.shiftType ?? employee.defaultShift;
      const weekOff = !isPayrollWorkingDay(day, settings.weekOffDay, shift?.workingDays ?? 6, false);
      if (!weekOff && !holidaySet.has(key) && !recordDates.has(key)) missingWorkingDays++;
    }
    const present = records.filter((record) => ["PRESENT", "LATE", "HALF_DAY"].includes(record.status)).length;
    const absent = records.filter((record) => record.status === "ABSENT").length + missingWorkingDays;
    const onLeave = records.filter((record) => record.status === "ON_LEAVE").length;
    const halfDays = records.filter((record) => record.status === "HALF_DAY").length;
    const workedMinutes = records.reduce((sum, record) => sum + record.workedMinutes, 0);
    const otMinutes = records.reduce((sum, record) => sum + record.otMinutes, 0);
    const base = { employeeCode: employee.employeeCode, name: `${employee.firstName} ${employee.lastName}`, department: employee.department?.name ?? "" };

    if (type === "late") {
      const effective = records.map(lateAfterGrace);
      const summary = aggregateLateMonth(effective, settings.lateRules, 0);
      rows.push({ ...base, lateMarks: summary.lateMarks, totalLateMinutes: summary.totalLateMinutes, halfDayTriggered: summary.halfDayTriggered, escalation: summary.escalation });
    } else if (type === "overtime") {
      const employeeLogs = logsByEmployee.get(employee.id) ?? [];
      const byType: Record<string, number> = {};
      for (const log of employeeLogs) byType[log.otType] = (byType[log.otType] || 0) + log.actualMinutes;
      const payable = settings.otRules.requirePreApproval ? ["APPROVED", "PAID"] : ["AUTO_DRAFT", "APPROVED", "PAID"];
      rows.push({
        ...base, totalOtMinutes: otMinutes,
        approvedOtMinutes: employeeLogs.filter((log) => payable.includes(log.status)).reduce((sum, log) => sum + log.actualMinutes, 0), byType,
      });
    } else {
      rows.push({
        ...base, present, absent, onLeave, halfDays,
        // Count by effective late minutes, not status alone: a HALF_DAY
        // record (worked <50%) can also carry late minutes, and payroll
        // deducts on minutes — the summary should agree with the late report.
        lateMarks: records.filter((record) => lateAfterGrace(record) > 0).length,
        otHours: Math.round((otMinutes / 60) * 10) / 10,
        totalWorkedHours: Math.round((workedMinutes / 60) * 10) / 10,
      });
    }
  }
  return rows;
}
