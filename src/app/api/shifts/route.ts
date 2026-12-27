import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { parsePagination, paginationMeta, dateOnlySchema } from "@/lib/validation";
import { addCalendarDays, dateOnlyInTimeZone, parseDateOnly } from "@/lib/utils";
import { getCompanySettings, isRangeInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { shiftWindow } from "@/lib/rules";
import { writeAudit } from "@/lib/audit";
import { parsePattern } from "@/lib/shift-rotation";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { assertPlant, manageableEmployeeWhere, rosterEmployeeWhere } from "./_lib";

/**
 * Shift types + current roster in one payload. The roster lists only people
 * the session may see (plant access, then the manager's team); changes need
 * shifts.manage and stay within the user's plants.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const shiftTypes = await db.shiftType.findMany({
    where: { companyId: session.companyId },
    include: { _count: { select: { assignments: true } } },
    orderBy: { startTime: "asc" },
  });

  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const canManage = ["ADMIN", "HR"].includes(session.role) && (await permissionScope(session, "shifts.manage")) !== "NONE";
  const settings = await getCompanySettings(session.companyId);
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const page = parsePagination(new URL(req.url), {defaultPageSize:200,maxPageSize:500});
  if (!page) return jsonError("Invalid page or pageSize");
  const where = {
      ...(isApprover ? { employee: await rosterEmployeeWhere(session) } : { employeeId: session.employeeId ?? "" }),
      OR: [{ endDate: null }, { endDate: { gte: today } }],
    };
  const total = await db.shiftAssignment.count({where});
  const assignments = await db.shiftAssignment.findMany({
    where,
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      shiftType: true,
    },
    orderBy: [{ startDate: "desc" }, {id:"asc"}], skip: page.skip, take: page.take,
  });

  return Response.json({ shiftTypes, assignments, isApprover, canManage, hasEmployee: !!session.employeeId, ...paginationMeta(total,page.page,page.pageSize) });
});

/** Upper bound for a shift's late grace (a sanity limit; the grace must also be shorter than the shift). */
const MAX_GRACE_MINUTES = 240;

/**
 * Why a shift's timings cannot work, or null: the unpaid break must be
 * shorter than the shift (overnight shifts included) and the late grace
 * shorter than the time actually worked.
 */
function shiftTimingProblem(t: { startTime: string; endTime: string; breakMinutes: number; graceMinutes: number }): string | null {
  const { scheduledMinutes } = shiftWindow(t.startTime, t.endTime, t.breakMinutes);
  if (t.startTime === t.endTime || !scheduledMinutes) return "Shift length must exceed its unpaid break";
  if (t.graceMinutes >= scheduledMinutes) return `Grace minutes must be shorter than the shift's working time (${scheduledMinutes} minutes after the break)`;
  return null;
}

const createSchema = z.object({
  action: z.literal("create"),
  name: z.string().min(1),
  code: z.string().min(1),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM 24-hour format"),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM 24-hour format"),
  graceMinutes: z.number().int().min(0).max(MAX_GRACE_MINUTES).default(10),
  breakMinutes: z.number().int().min(0).max(1440).default(60),
  isNightShift: z.boolean().default(false),
  workingDays: z.number().int().min(1).max(7).default(6),
  color: z.string().default("#4F46E5"),
  // Plant this shift type is used at; null = any plant.
  locationId: z.string().min(1).nullable().optional(),
});

const assignSchema = z.object({
  action: z.literal("assign"),
  employeeId: z.string().min(1),
  shiftTypeId: z.string().min(1),
  startDate: dateOnlySchema,
});

// Explicit optionals (no defaults): an edit changes only the fields it sends.
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM 24-hour format");
const updateSchema = z.object({
  action: z.literal("update"),
  id: z.string().min(1),
  name: z.string().trim().min(1).optional(),
  startTime: time.optional(),
  endTime: time.optional(),
  graceMinutes: z.number().int().min(0).max(MAX_GRACE_MINUTES).optional(),
  breakMinutes: z.number().int().min(0).max(1440).optional(),
  isNightShift: z.boolean().optional(),
  workingDays: z.number().int().min(1).max(7).optional(),
  color: z.string().optional(),
  locationId: z.string().min(1).nullable().optional(),
});

const deleteTypeSchema = z.object({ action: z.literal("delete"), id: z.string().min(1) });

const editAssignmentSchema = z.object({
  action: z.literal("update-assignment"),
  id: z.string().min(1),
  shiftTypeId: z.string().min(1).optional(),
  startDate: dateOnlySchema.optional(),
});

const deleteAssignmentSchema = z.object({ action: z.literal("delete-assignment"), id: z.string().min(1) });

const bodySchema = z.union([createSchema, assignSchema, updateSchema, deleteTypeSchema, editAssignmentSchema, deleteAssignmentSchema]);

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid data"));

  const d = parsed.data;
  if (d.action === "create") {
    const timing = shiftTimingProblem(d);
    if (timing) return jsonError(timing);
    if (!(await ownPlant(session.companyId, d.locationId))) return jsonError("The plant does not belong to this company", 400);
    await assertPlant(session, d.locationId);
    const shiftType = await db.$transaction(async (tx) => {
    const shiftType = await tx.shiftType.create({
      data: {
        companyId: session.companyId,
        name: d.name,
        code: d.code.toUpperCase(),
        startTime: d.startTime,
        endTime: d.endTime,
        graceMinutes: d.graceMinutes,
        breakMinutes: d.breakMinutes,
        isNightShift: d.isNightShift,
        workingDays: d.workingDays,
        color: d.color,
        locationId: d.locationId ?? null,
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_CREATED", entity: "ShiftType", entityId: shiftType.id, meta: { code: shiftType.code } }, tx);
    return shiftType;
  });
    return Response.json({ shiftType }, { status: 201 });
  }

  if (d.action === "update") return updateShiftType(session, d);
  if (d.action === "delete") return deleteShiftType(session, d.id);
  if (d.action === "update-assignment" || d.action === "delete-assignment") return changeAssignment(session, d);

  // action === "assign": both employee and shift must belong to this company.
  const [employee, shift] = await Promise.all([
    db.employee.findFirst({ where: { AND: [await manageableEmployeeWhere(session), { id: d.employeeId }] }, select: { id: true } }),
    db.shiftType.findFirst({ where: { id: d.shiftTypeId, companyId: session.companyId }, select: { id: true } }),
  ]);
  if (!employee || !shift) return jsonError("Employee or shift not found", 404);
  const startDate = parseDateOnly(d.startDate)!;
  const settings = await getCompanySettings(session.companyId);
  if (startDate < dateOnlyInTimeZone(new Date(), settings.timezone)) {
    return jsonError("Backdated shift assignments are not supported; preserve historical payroll records", 409);
  }
  const assignment = await db.$transaction(async (tx) => {
    // Serialize assignments for one employee so concurrent requests cannot
    // both create overlapping roster entries.
    await tx.$queryRaw`SELECT id FROM Employee WHERE id = ${d.employeeId} AND companyId = ${session.companyId} FOR UPDATE`;
    const rows = await tx.shiftAssignment.findMany({
      where: { employeeId: d.employeeId, employee: { companyId: session.companyId }, OR: [{ endDate: null }, { endDate: { gte: startDate } }] },
      orderBy: { startDate: "asc" },
    });
    if (rows.some((row) => row.startDate >= startDate) || rows.length > 1) {
      throw new ApiError(409, "A shift assignment already exists on or after this date; choose a later date");
    }
    if (rows.length === 1) {
      await tx.shiftAssignment.update({ where: { id: rows[0].id }, data: { endDate: addCalendarDays(startDate, -1) } });
    }
    const created = await tx.shiftAssignment.create({
      data: { employeeId: d.employeeId, shiftTypeId: d.shiftTypeId, startDate },
      include: { shiftType: true, employee: { select: { firstName: true, lastName: true } } },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ASSIGNED", entity: "ShiftAssignment", entityId: created.id, meta: { employeeId: d.employeeId, shiftTypeId: d.shiftTypeId } }, tx);
    return created;
  });
  return Response.json({ assignment }, { status: 201 });
});

type Session = Awaited<ReturnType<typeof requireAuth>>;

/** A shift type's plant must be a location of the same company (null/absent = any plant). */
async function ownPlant(companyId: string, locationId: string | null | undefined) {
  return !locationId || (await db.location.count({ where: { id: locationId, companyId } })) === 1;
}

/** Months already processed by payroll in which this shift type was worked. */
async function workedInLockedPayroll(companyId: string, shiftTypeId: string) {
  const runs = await db.payrollRun.findMany({ where: { companyId, status: { in: ["PROCESSING", "COMPLETED", "LOCKED"] } }, select: { month: true } });
  if (!runs.length) return false;
  const months = runs.map((r) => {
    const start = parseDateOnly(`${r.month}-01`)!;
    return { date: { gte: start, lt: new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1)) } };
  });
  return (await db.attendanceRecord.count({ where: { companyId, shiftTypeId, OR: months } })) > 0;
}

async function updateShiftType(session: Session, d: z.infer<typeof updateSchema>) {
  const current = await db.shiftType.findFirst({ where: { id: d.id, companyId: session.companyId } });
  if (!current) return jsonError("Shift not found", 404);
  await assertPlant(session, current.locationId);
  const next = {
    startTime: d.startTime ?? current.startTime, endTime: d.endTime ?? current.endTime, breakMinutes: d.breakMinutes ?? current.breakMinutes,
    graceMinutes: d.graceMinutes ?? current.graceMinutes, workingDays: d.workingDays ?? current.workingDays, isNightShift: d.isNightShift ?? current.isNightShift,
  };
  const timing = shiftTimingProblem(next);
  if (timing) return jsonError(timing);
  if (!(await ownPlant(session.companyId, d.locationId))) return jsonError("The plant does not belong to this company", 400);
  await assertPlant(session, d.locationId);
  const timingChanged = (Object.keys(next) as (keyof typeof next)[]).some((key) => next[key] !== current[key]);
  // Payroll already processed reads hours, grace and working days from the
  // shift type: changing them would silently rewrite closed months.
  if (timingChanged && await workedInLockedPayroll(session.companyId, current.id)) {
    return jsonError("This shift was worked in a payroll month that is already processed, so its timings cannot change. Create a new shift type and assign it from a future date instead.", 409);
  }
  const shiftType = await db.$transaction(async (tx) => {
    const updated = await tx.shiftType.update({ where: { id: current.id }, data: { ...next, ...(d.name ? { name: d.name } : {}), ...(d.color ? { color: d.color } : {}), ...(d.locationId !== undefined ? { locationId: d.locationId } : {}) } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_UPDATED", entity: "ShiftType", entityId: current.id, meta: { before: { ...current }, after: { ...updated } } }, tx);
    return updated;
  });
  return Response.json({ shiftType });
}

async function deleteShiftType(session: Session, id: string) {
  const shift = await db.shiftType.findFirst({
    where: { id, companyId: session.companyId },
    include: { _count: { select: { assignments: true, employees: true, attendance: true, overtimeLogs: true, siteAssignments: true } } },
  });
  if (!shift) return jsonError("Shift not found", 404);
  await assertPlant(session, shift.locationId);
  const used = Object.values(shift._count).some((n) => n > 0);
  if (used) return jsonError("This shift is in use (roster, default shift, attendance, overtime or site duty) and cannot be deleted", 409);
  // Rotation patterns reference shift types by id inside JSON (no foreign key).
  const rotations = await db.shiftRotation.findMany({ where: { companyId: session.companyId }, select: { name: true, patternJson: true } });
  const inRotation = rotations.find((r) => parsePattern(r.patternJson).some((step) => step.shiftTypeId === shift.id));
  if (inRotation) return jsonError(`This shift is used by the rotation "${inRotation.name}" and cannot be deleted`, 409);
  await db.$transaction(async (tx) => {
    await tx.shiftType.delete({ where: { id: shift.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_DELETED", entity: "ShiftType", entityId: shift.id, meta: { code: shift.code } }, tx);
  });
  return Response.json({ ok: true });
}

/**
 * Edit or withdraw a roster entry that has not started yet. Entries already
 * in effect are history (attendance and payroll read them); change those by
 * assigning a new shift from a future date.
 */
async function changeAssignment(session: Session, d: z.infer<typeof editAssignmentSchema> | z.infer<typeof deleteAssignmentSchema>) {
  const settings = await getCompanySettings(session.companyId);
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const manageable = await manageableEmployeeWhere(session);
  const result = await db.$transaction(async (tx) => {
    const row = await tx.shiftAssignment.findFirst({ where: { id: d.id, employee: manageable } });
    if (!row) throw new ApiError(404, "Assignment not found");
    await tx.$queryRaw`SELECT id FROM Employee WHERE id = ${row.employeeId} AND companyId = ${session.companyId} FOR UPDATE`;
    if (row.startDate < today) throw new ApiError(409, "This assignment has already started; assign a new shift from a future date instead");
    if (await isRangeInLockedPayroll(session.companyId, row.startDate, row.endDate ?? row.startDate)) throw new ApiError(409, PAYROLL_LOCKED_MESSAGE);
    // The entry just before this one ends the day before it starts.
    const previous = await tx.shiftAssignment.findFirst({ where: { employeeId: row.employeeId, id: { not: row.id }, startDate: { lt: row.startDate } }, orderBy: { startDate: "desc" } });
    const following = await tx.shiftAssignment.findFirst({ where: { employeeId: row.employeeId, id: { not: row.id }, startDate: { gt: row.startDate } }, orderBy: { startDate: "asc" } });
    const joinsPrevious = previous?.endDate && previous.endDate.getTime() === addCalendarDays(row.startDate, -1).getTime();
    if (d.action === "delete-assignment") {
      await tx.shiftAssignment.delete({ where: { id: row.id } });
      // Close the gap: the earlier shift continues for the withdrawn period.
      if (previous && joinsPrevious) await tx.shiftAssignment.update({ where: { id: previous.id }, data: { endDate: row.endDate } });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ASSIGNMENT_DELETED", entity: "ShiftAssignment", entityId: row.id, meta: { employeeId: row.employeeId, shiftTypeId: row.shiftTypeId, startDate: row.startDate.toISOString().slice(0, 10) } }, tx);
      return { deleted: true };
    }
    const shiftTypeId = d.shiftTypeId ?? row.shiftTypeId;
    if (!await tx.shiftType.count({ where: { id: shiftTypeId, companyId: session.companyId } })) throw new ApiError(404, "Shift not found");
    const startDate = d.startDate ? parseDateOnly(d.startDate)! : row.startDate;
    if (startDate < today) throw new ApiError(409, "Choose today or a later date");
    if (row.endDate && startDate > row.endDate) throw new ApiError(409, "The start date must be on or before the assignment's end date");
    if (following && startDate >= following.startDate) throw new ApiError(409, "Another assignment starts on or before that date; choose an earlier date or remove it first");
    if (previous && startDate <= previous.startDate) throw new ApiError(409, "The previous assignment starts on or after that date; choose a later date");
    if (await isRangeInLockedPayroll(session.companyId, startDate, row.endDate ?? startDate)) throw new ApiError(409, PAYROLL_LOCKED_MESSAGE);
    if (previous && (joinsPrevious || !previous.endDate || previous.endDate >= startDate)) {
      await tx.shiftAssignment.update({ where: { id: previous.id }, data: { endDate: addCalendarDays(startDate, -1) } });
    }
    const updated = await tx.shiftAssignment.update({ where: { id: row.id }, data: { shiftTypeId, startDate }, include: { shiftType: true, employee: { select: { firstName: true, lastName: true } } } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ASSIGNMENT_UPDATED", entity: "ShiftAssignment", entityId: row.id, meta: { before: { shiftTypeId: row.shiftTypeId, startDate: row.startDate.toISOString().slice(0, 10) }, after: { shiftTypeId, startDate: startDate.toISOString().slice(0, 10) } } }, tx);
    return { assignment: updated };
  });
  return Response.json(result);
}
