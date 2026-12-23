import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { dateOnlySchema } from "@/lib/validation";
import { addCalendarDays, parseDateOnly } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";
import { isDateInLockedPayroll, isRangeInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { rangesOverlap } from "@/lib/shift-rotation";
import { companyTodayFor, manageableEmployeeWhere, OPEN_END, rosterEmployeeWhere, type Session } from "../../_lib";

/**
 * Employees on a rotation for a date range. One rotation per employee per
 * day (no overlaps); nothing may change inside a processed payroll month.
 */

export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  await requirePermission(session, "shifts.view");
  const url = new URL(req.url);
  const rotationId = url.searchParams.get("rotationId");
  const employeeId = url.searchParams.get("employeeId");
  const assignments = await db.rotationAssignment.findMany({
    where: {
      rotation: { companyId: session.companyId },
      employee: await rosterEmployeeWhere(session),
      ...(rotationId ? { rotationId } : {}),
      ...(employeeId ? { employeeId } : {}),
    },
    include: { rotation: { select: { id: true, name: true, cycleDays: true } }, employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } } },
    orderBy: [{ startDate: "desc" }],
    take: 500,
  });
  return Response.json({ assignments });
});

const assignSchema = z.object({
  rotationId: z.string().min(1),
  employeeIds: z.array(z.string().min(1)).min(1).max(200),
  startDate: dateOnlySchema,
  endDate: dateOnlySchema.nullable().optional(),
  offsetDays: z.number().int().min(0).default(0),
});

async function lockEmployees(tx: Prisma.TransactionClient, companyId: string, ids: string[]) {
  for (const id of [...ids].sort()) await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
}

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const parsed = assignSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid rotation assignment"));
  const d = parsed.data;
  const startDate = parseDateOnly(d.startDate)!;
  const endDate = d.endDate ? parseDateOnly(d.endDate)! : null;
  if (endDate && endDate < startDate) return jsonError("The end date must be on or after the start date");
  const rotation = await db.shiftRotation.findFirst({ where: { id: d.rotationId, companyId: session.companyId } });
  if (!rotation) return jsonError("Rotation not found", 404);
  if (!rotation.isActive) return jsonError("This rotation is inactive; activate it before assigning employees", 409);
  if (d.offsetDays >= rotation.cycleDays) return jsonError(`The starting day must be within the ${rotation.cycleDays}-day cycle`);
  if (await isRangeInLockedPayroll(session.companyId, startDate, endDate ?? OPEN_END)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  const ids = [...new Set(d.employeeIds)];
  const employees = await db.employee.findMany({ where: { AND: [await manageableEmployeeWhere(session), { id: { in: ids } }] }, select: { id: true, firstName: true, lastName: true, locationId: true, status: true } });
  if (employees.length !== ids.length) return jsonError("Employee not found", 404);
  const exited = employees.find((e) => e.status === "EXITED");
  if (exited) return jsonError(`${exited.firstName} ${exited.lastName} has exited`, 409);
  if (rotation.locationId) {
    const elsewhere = employees.find((e) => e.locationId !== rotation.locationId);
    if (elsewhere) return jsonError(`${elsewhere.firstName} ${elsewhere.lastName} is not at this rotation's plant`, 409);
  }

  const created = await db.$transaction(async (tx) => {
    await lockEmployees(tx, session.companyId, ids);
    const existing = await tx.rotationAssignment.findMany({ where: { employeeId: { in: ids }, startDate: { lte: endDate ?? OPEN_END }, OR: [{ endDate: null }, { endDate: { gte: startDate } }] }, include: { rotation: { select: { name: true } } } });
    const clash = existing.find((row) => rangesOverlap(row, { startDate, endDate }));
    if (clash) {
      const who = employees.find((e) => e.id === clash.employeeId)!;
      throw new ApiError(409, `${who.firstName} ${who.lastName} is already on ${clash.rotation.name} from ${clash.startDate.toISOString().slice(0, 10)}; end that assignment first`);
    }
    const rows = [];
    for (const employee of employees) {
      const row = await tx.rotationAssignment.create({ data: { rotationId: rotation.id, employeeId: employee.id, startDate, endDate, offsetDays: d.offsetDays } });
      rows.push(row);
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ROTATION_ASSIGNED", entity: "ShiftRotation", entityId: rotation.id, meta: { employeeIds: ids, startDate: d.startDate, endDate: d.endDate ?? null, offsetDays: d.offsetDays } }, tx);
    return rows;
  });
  return Response.json({ assignments: created }, { status: 201 });
});

const endSchema = z.object({ id: z.string().min(1), endDate: dateOnlySchema.nullable() });

async function ownAssignment(session: Session, id: string) {
  const row = await db.rotationAssignment.findFirst({ where: { id, rotation: { companyId: session.companyId }, employee: await manageableEmployeeWhere(session) } });
  if (!row) throw new ApiError(404, "Rotation assignment not found");
  return row;
}

/** Change (end, extend or reopen) an assignment's end date. */
export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const parsed = endSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid end date"));
  const row = await ownAssignment(session, parsed.data.id);
  const endDate = parsed.data.endDate ? parseDateOnly(parsed.data.endDate)! : null;
  if (endDate && endDate < row.startDate) return jsonError("The end date must be on or after the start date");
  // The days whose rotation changes: between the old and the new end.
  const oldEnd = row.endDate ?? OPEN_END;
  const newEnd = endDate ?? OPEN_END;
  if (oldEnd.getTime() !== newEnd.getTime()) {
    const [from, to] = newEnd < oldEnd ? [addCalendarDays(newEnd, 1), oldEnd] : [addCalendarDays(oldEnd, 1), newEnd];
    if (await isRangeInLockedPayroll(session.companyId, from, to)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  }
  const updated = await db.$transaction(async (tx) => {
    await lockEmployees(tx, session.companyId, [row.employeeId]);
    const others = await tx.rotationAssignment.findMany({ where: { employeeId: row.employeeId, id: { not: row.id } } });
    if (others.some((o) => rangesOverlap(o, { startDate: row.startDate, endDate }))) throw new ApiError(409, "That end date overlaps the employee's next rotation assignment");
    const next = await tx.rotationAssignment.update({ where: { id: row.id }, data: { endDate } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ROTATION_ASSIGNMENT_UPDATED", entity: "RotationAssignment", entityId: row.id, meta: { employeeId: row.employeeId, before: row.endDate?.toISOString().slice(0, 10) ?? null, after: parsed.data.endDate } }, tx);
    return next;
  });
  return Response.json({ assignment: updated });
});

/** Remove an assignment that has not started yet (end a started one instead). */
export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Assignment id is required");
  const row = await ownAssignment(session, id);
  const { today } = await companyTodayFor(session.companyId);
  if (row.startDate < today) return jsonError("This assignment has already started; set an end date instead", 409);
  if (await isDateInLockedPayroll(session.companyId, row.startDate)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  await db.$transaction(async (tx) => {
    await tx.rotationAssignment.delete({ where: { id: row.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ROTATION_UNASSIGNED", entity: "RotationAssignment", entityId: row.id, meta: { employeeId: row.employeeId, rotationId: row.rotationId } }, tx);
  });
  return Response.json({ ok: true });
});
