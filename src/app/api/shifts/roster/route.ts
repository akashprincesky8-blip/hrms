import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { dateOnlySchema, paginationMeta, parsePagination } from "@/lib/validation";
import { addCalendarDays, parseDateOnly, weekStart } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";
import { isRangeInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { buildCalendar, daysBetween } from "@/lib/shift-rotation";
import { companyTodayFor, manageableEmployeeWhere, rosterEmployeeWhere, shiftFitsPlant } from "../_lib";

/**
 * Roster grid: employees × days with the resolved shift, week-off, holiday
 * and approved leave. ?from=YYYY-MM-DD&view=week|month (default: this week),
 * optional locationId / departmentId, paginated by employee.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "shifts.view");
  const url = new URL(req.url);
  const { settings, today } = await companyTodayFor(session.companyId);
  const view = url.searchParams.get("view") === "month" ? "month" : "week";
  const fromParam = url.searchParams.get("from");
  const anchor = fromParam ? parseDateOnly(fromParam) : today;
  if (!anchor) return jsonError("Invalid date");
  const from = view === "week" ? (fromParam ? anchor : weekStart(anchor)) : new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), 1));
  const to = view === "week" ? addCalendarDays(from, 6) : new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() + 1, 0));
  const page = parsePagination(url, { defaultPageSize: 50, maxPageSize: 200 });
  if (!page) return jsonError("Invalid page or pageSize");
  const locationId = url.searchParams.get("locationId");
  const departmentId = url.searchParams.get("departmentId");

  const where = {
    AND: [
      await rosterEmployeeWhere(session),
      { status: { not: "EXITED" as const }, dateOfJoining: { lte: to } },
      ...(locationId ? [{ locationId }] : []),
      ...(departmentId ? [{ departmentId }] : []),
    ],
  };
  const [total, employees, shiftTypes] = await Promise.all([
    db.employee.count({ where }),
    db.employee.findMany({
      where,
      select: { id: true, firstName: true, lastName: true, employeeCode: true, locationId: true, departmentId: true, defaultShiftId: true, location: { select: { name: true } }, department: { select: { name: true } } },
      orderBy: [{ firstName: "asc" }, { id: "asc" }],
      skip: page.skip,
      take: page.take,
    }),
    db.shiftType.findMany({ where: { companyId: session.companyId }, select: { id: true, code: true, name: true, color: true, startTime: true, endTime: true, locationId: true }, orderBy: { startTime: "asc" } }),
  ]);
  const calendar = await buildCalendar(session.companyId, employees, from, to, settings.weekOffDay);
  const dates: string[] = [];
  for (let day = from; day <= to; day = addCalendarDays(day, 1)) dates.push(day.toISOString().slice(0, 10));
  return Response.json({
    from: dates[0], to: dates[dates.length - 1], view, dates, shiftTypes,
    rows: employees.map((e) => ({ employee: { id: e.id, firstName: e.firstName, lastName: e.lastName, employeeCode: e.employeeCode, locationId: e.locationId, departmentId: e.departmentId, location: e.location, department: e.department }, days: calendar.get(e.id) ?? [] })),
    canManage: ["ADMIN", "HR"].includes(session.role),
    ...paginationMeta(total, page.page, page.pageSize),
  });
});

const bulkSchema = z.object({
  employeeIds: z.array(z.string().min(1)).min(1).max(200),
  shiftTypeId: z.string().min(1),
  startDate: dateOnlySchema,
  endDate: dateOnlySchema,
});

/**
 * Bulk assign one shift to many employees for [startDate, endDate]: one
 * bounded roster row each, all or nothing. Same rules as a single
 * assignment (company shift and employee, no backdating, no processed
 * payroll month); the shift must suit each employee's plant. A bounded row
 * already inside the range is replaced; any other row starting inside it is
 * a conflict (remove it first).
 */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const parsed = bulkSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid roster assignment"));
  const d = parsed.data;
  const startDate = parseDateOnly(d.startDate)!;
  const endDate = parseDateOnly(d.endDate)!;
  if (endDate < startDate) return jsonError("The end date must be on or after the start date");
  if (daysBetween(startDate, endDate) > 366) return jsonError("Assign at most one year at a time");
  const { today } = await companyTodayFor(session.companyId);
  if (startDate < today) return jsonError("Backdated shift assignments are not supported; preserve historical payroll records", 409);
  if (await isRangeInLockedPayroll(session.companyId, startDate, endDate)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  const shift = await db.shiftType.findFirst({ where: { id: d.shiftTypeId, companyId: session.companyId }, select: { id: true, name: true, locationId: true } });
  if (!shift) return jsonError("Employee or shift not found", 404);
  const ids = [...new Set(d.employeeIds)];
  const employees = await db.employee.findMany({ where: { AND: [await manageableEmployeeWhere(session), { id: { in: ids } }] }, select: { id: true, firstName: true, lastName: true, locationId: true, status: true } });
  if (employees.length !== ids.length) return jsonError("Employee or shift not found", 404);
  const exited = employees.find((e) => e.status === "EXITED");
  if (exited) return jsonError(`${exited.firstName} ${exited.lastName} has exited`, 409);
  const elsewhere = employees.find((e) => !shiftFitsPlant(shift, e.locationId));
  if (elsewhere) return jsonError(`${shift.name} belongs to another plant than ${elsewhere.firstName} ${elsewhere.lastName}'s`, 409);

  const result = await db.$transaction(async (tx) => {
    for (const id of [...ids].sort()) await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${id} AND "companyId" = ${session.companyId} FOR UPDATE`;
    const inside = await tx.shiftAssignment.findMany({ where: { employeeId: { in: ids }, startDate: { gte: startDate, lte: endDate } } });
    const conflict = inside.find((row) => !row.endDate || row.endDate > endDate);
    if (conflict) {
      const who = employees.find((e) => e.id === conflict.employeeId)!;
      throw new ApiError(409, `${who.firstName} ${who.lastName} has a shift assignment starting ${conflict.startDate.toISOString().slice(0, 10)} that continues past this range; edit or remove it first`);
    }
    if (inside.length) await tx.shiftAssignment.deleteMany({ where: { id: { in: inside.map((row) => row.id) } } });
    const rows = [];
    for (const employee of employees) {
      rows.push(await tx.shiftAssignment.create({ data: { employeeId: employee.id, shiftTypeId: shift.id, startDate, endDate, isRecurring: false } }));
    }
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "SHIFT_BULK_ASSIGNED", entity: "ShiftAssignment",
      meta: { shiftTypeId: shift.id, employeeIds: ids, startDate: d.startDate, endDate: d.endDate, created: rows.map((r) => r.id), replaced: inside.map((r) => r.id) },
    }, tx);
    return { assignments: rows, replaced: inside.length };
  });
  return Response.json(result, { status: 201 });
});
