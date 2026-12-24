import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { buildCalendar } from "./shift-rotation";
import { parseDateOnly } from "./utils";

/** Always combine with tenant checks. An unlinked manager has no team. */
export function teamScope(session: { role: string; employeeId?: string | null }): Prisma.EmployeeWhereInput {
  if (session.role !== "MANAGER") return {};
  if (!session.employeeId) return { id: { in: [] } };
  return { OR: [{ id: session.employeeId }, { managerId: session.employeeId }] };
}

/**
 * Working days of an employee in [start, end] for leave, from the same day
 * calendar as attendance, the roster and payroll (buildCalendar): site and
 * roster shifts, shift rotations (their week-offs), the company weekly off,
 * company holidays and the holidays of the employee's own plant. A day is a
 * leave day when it is a scheduled working day (status SHIFT, or LEAVE when
 * other approved leave is already recorded on it, or UNSCHEDULED when the
 * company has no shift types at all, which payroll also treats as working).
 * Week-offs and holidays (paid or unpaid) are never charged, as before; the
 * sandwich rule is applied on top by chargeableLeaveDays (src/lib/leave.ts).
 */
export async function leaveCalendar(
  companyId: string,
  employeeId: string,
  start: Date,
  end: Date,
  weekOffDay: number,
  client: Prisma.TransactionClient | typeof db = db,
): Promise<Date[]> {
  const employee = await client.employee.findFirstOrThrow({
    where: { id: employeeId, companyId },
    select: { id: true, locationId: true, defaultShiftId: true },
  });
  const days = (await buildCalendar(companyId, [employee], start, end, weekOffDay, client)).get(employee.id) ?? [];
  return days
    .filter((day) => day.status === "SHIFT" || day.status === "LEAVE" || day.status === "UNSCHEDULED")
    .map((day) => parseDateOnly(day.date)!);
}
