import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { isPayrollWorkingDay } from "./rules";
import { addCalendarDays } from "./utils";

/** Always combine with tenant checks. An unlinked manager has no team. */
export function teamScope(session: { role: string; employeeId?: string | null }): Prisma.EmployeeWhereInput {
  if (session.role !== "MANAGER") return {};
  if (!session.employeeId) return { id: { in: [] } };
  return { OR: [{ id: session.employeeId }, { managerId: session.employeeId }] };
}

export async function leaveCalendar(
  companyId: string,
  employeeId: string,
  start: Date,
  end: Date,
  weekOffDay: number,
) {
  const [employee, holidays] = await Promise.all([
    db.employee.findFirstOrThrow({
      where: { id: employeeId, companyId },
      select: {
        defaultShift: { select: { workingDays: true } },
        shiftAssignments: {
          where: { startDate: { lte: end }, OR: [{ endDate: null }, { endDate: { gte: start } }] },
          orderBy: { startDate: "desc" },
          include: { shiftType: { select: { workingDays: true } } },
        },
      },
    }),
    db.holiday.findMany({ where: { companyId, date: { gte: start, lte: end } }, select: { date: true } }),
  ]);
  const closed = new Set(holidays.map((h) => h.date.getTime()));
  const result: Date[] = [];
  for (let day = start; day <= end; day = addCalendarDays(day, 1)) {
    const shift =
      employee.shiftAssignments.find((a) => a.startDate <= day && (!a.endDate || a.endDate >= day))?.shiftType ??
      employee.defaultShift;
    if (isPayrollWorkingDay(day, weekOffDay, shift?.workingDays ?? 6, closed.has(day.getTime()))) result.push(day);
  }
  return result;
}
