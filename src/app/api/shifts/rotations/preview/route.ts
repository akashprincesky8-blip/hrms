import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { parseDateOnly, addCalendarDays } from "@/lib/utils";
import { buildCalendar, parsePattern, previewPattern } from "@/lib/shift-rotation";
import { companyTodayFor, rosterEmployeeWhere } from "../../_lib";

/**
 * Next N days (default 14, at most 92).
 *   ?employeeId=…[&from=YYYY-MM-DD]  – the employee's resolved days (roster, rotation, holidays, leave)
 *   ?rotationId=…&startDate=…&offsetDays=…  – what a rotation would give, before assigning it
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const days = Number(url.searchParams.get("days") ?? 14);
  if (!Number.isInteger(days) || days < 1 || days > 92) return jsonError("Preview between 1 and 92 days");
  const { settings, today } = await companyTodayFor(session.companyId);
  const fromParam = url.searchParams.get("from") ?? url.searchParams.get("startDate");
  const from = fromParam ? parseDateOnly(fromParam) : today;
  if (!from) return jsonError("Invalid date");

  const rotationId = url.searchParams.get("rotationId");
  if (rotationId) {
    if (!["ADMIN", "HR", "MANAGER"].includes(session.role)) return jsonError("You do not have permission for this action", 403);
    const rotation = await db.shiftRotation.findFirst({ where: { id: rotationId, companyId: session.companyId } });
    if (!rotation) return jsonError("Rotation not found", 404);
    const offset = Number(url.searchParams.get("offsetDays") ?? 0);
    if (!Number.isInteger(offset) || offset < 0 || offset >= rotation.cycleDays) return jsonError(`The starting day must be within the ${rotation.cycleDays}-day cycle`);
    return Response.json({ days: previewPattern(parsePattern(rotation.patternJson), from, offset, days) });
  }

  const employeeId = url.searchParams.get("employeeId") ?? session.employeeId;
  if (!employeeId) return jsonError("Choose an employee");
  const employee = await db.employee.findFirst({ where: { AND: [await rosterEmployeeWhere(session), { id: employeeId }] }, select: { id: true, locationId: true, defaultShiftId: true } });
  if (!employee) return jsonError("Employee not found", 404);
  const calendar = await buildCalendar(session.companyId, [employee], from, addCalendarDays(from, days - 1), settings.weekOffDay);
  return Response.json({ days: calendar.get(employee.id) ?? [] });
});
