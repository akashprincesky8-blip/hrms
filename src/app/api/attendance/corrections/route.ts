import { z } from "zod";
import type { AttendanceRecord, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee } from "@/lib/notify";
import { getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { attendanceLockedMessage, lockedAttendanceMonth, WORKED_STATUSES } from "@/lib/attendance-lock";
import { computeDay, describeWriteRefusal, suspensionOn, syncOvertime } from "@/lib/punch-log";
import { inOvernightTail, parseHHMM } from "@/lib/rules";
import { addCalendarDays, dateOnlyInTimeZone, parseDateOnly, zonedDateTimeToUtc } from "@/lib/utils";
import { dateOnlySchema, monthSchema } from "@/lib/validation";
import { logError } from "@/lib/logger";

/**
 * HR attendance correction of one employee/day (ADMIN/HR, plant-scoped).
 *
 * `POST { employeeId, date, checkIn?, checkOut?, status?, reason }` — times
 * are company-local HH:MM (null clears one); the day is recomputed exactly
 * like a live punch (computePunchPair), the old and new values are kept in
 * AttendanceCorrection and the audit log. Refused inside a payroll month that
 * is processing or completed; an attendance-lock trigger refusal is reported
 * as such. A day of disciplinary suspension cannot be given punches or a
 * worked status (PRESENT, LATE, HALF_DAY): payroll pays it as suspension.
 *
 * A regularization still pending for the day is closed (CANCELLED, with a
 * note): approving it later would silently replace HR's correction.
 *
 * `GET ?employeeId&date|month|from&to` — correction history; with
 * employeeId + date also the current record of that day, the pending
 * regularization of that day, and why the day cannot be changed (locked).
 */
const TIME = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Time must be HH:MM");
const STATUSES = ["PRESENT", "LATE", "HALF_DAY", "ABSENT", "WEEK_OFF", "HOLIDAY"] as const;
const schema = z.object({
  employeeId: z.string().min(1),
  date: dateOnlySchema,
  checkIn: TIME.nullable().optional(),
  checkOut: TIME.nullable().optional(),
  status: z.enum(STATUSES).optional(),
  reason: z.string().trim().min(10, "Give a reason of at least 10 characters").max(500),
});

function snapshot(r: AttendanceRecord | null) {
  if (!r) return null;
  return {
    checkInAt: r.checkInAt?.toISOString() ?? null, checkOutAt: r.checkOutAt?.toISOString() ?? null, status: r.status,
    lateMinutes: r.lateMinutes, earlyLeaveMinutes: r.earlyLeaveMinutes, workedMinutes: r.workedMinutes, otMinutes: r.otMinutes,
    shiftTypeId: r.shiftTypeId, source: r.source, notes: r.notes,
  };
}

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "attendance.correct", "PLANT");
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the correction"));
  const input = parsed.data;
  if (input.checkIn === undefined && input.checkOut === undefined && input.status === undefined) {
    return jsonError("Change the check-in, check-out or status");
  }
  const employee = await db.employee.findFirst({
    where: { id: input.employeeId, companyId: session.companyId, AND: [await scopedEmployeeWhere(session, scope)] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, dateOfJoining: true },
  });
  if (!employee) throw new ApiError(404, "Employee not found");
  if (employee.id === session.employeeId) throw new ApiError(403, "Your own attendance has to be corrected by someone else");
  const date = parseDateOnly(input.date)!;
  const settings = await getCompanySettings(session.companyId);
  const tz = settings.timezone;
  if (date > dateOnlyInTimeZone(new Date(), tz)) return jsonError("The date is in the future");
  if (date < dateOnlyInTimeZone(employee.dateOfJoining, "UTC")) return jsonError("The date is before the employee's date of joining");
  if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);

  const before = await db.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
  if (before?.status === "ON_LEAVE") return jsonError("Approved leave exists for this day; cancel the leave before correcting attendance", 409);
  const shift = before?.shiftTypeId
    ? await db.shiftType.findFirst({ where: { id: before.shiftTypeId, companyId: session.companyId } })
    : await resolveShift(session.companyId, employee.id, date);

  // New check-in/out: a time in the night-shift tail is on the next calendar day.
  let checkInAt = before?.checkInAt ?? null;
  let checkOutAt = before?.checkOutAt ?? null;
  if (input.checkIn !== undefined) {
    if (input.checkIn === null) checkInAt = null;
    else {
      const day = inOvernightTail(shift, parseHHMM(input.checkIn)) ? addCalendarDays(date, 1) : date;
      checkInAt = zonedDateTimeToUtc(day.toISOString().slice(0, 10), input.checkIn, tz);
    }
  }
  if (input.checkOut !== undefined) {
    if (input.checkOut === null) checkOutAt = null;
    else {
      const base = checkInAt ? dateOnlyInTimeZone(checkInAt, tz) : date;
      checkOutAt = zonedDateTimeToUtc(base.toISOString().slice(0, 10), input.checkOut, tz);
      if (checkOutAt && checkInAt && checkOutAt <= checkInAt) checkOutAt = zonedDateTimeToUtc(addCalendarDays(base, 1).toISOString().slice(0, 10), input.checkOut, tz);
    }
  }
  if (checkInAt && checkOutAt) {
    if (checkOutAt <= checkInAt) return jsonError("Check-out must be after check-in");
    if (checkOutAt.getTime() - checkInAt.getTime() > 24 * 60 * 60 * 1000) return jsonError("A shift cannot exceed 24 hours");
  }
  if ((checkInAt && checkInAt.getTime() > Date.now()) || (checkOutAt && checkOutAt.getTime() > Date.now())) {
    return jsonError("Corrected punches must already have happened");
  }
  if (checkOutAt && !checkInAt) return jsonError("Set a check-in together with the check-out");
  const suspended = await suspensionOn(db, session.companyId, employee.id, date);
  const worked = !!checkInAt || (WORKED_STATUSES as readonly string[]).includes(input.status ?? "");
  if (suspended && worked) {
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "ATTENDANCE_CORRECTION_REFUSED_SUSPENDED", entity: "Employee", entityId: employee.id,
      meta: { date: input.date, caseNo: suspended.caseNo },
    });
    return jsonError(`${employee.firstName} ${employee.lastName} is under suspension on ${input.date} (case ${suspended.caseNo}); the day cannot have punches or be marked worked. Clear the punches or mark it absent instead.`, 409);
  }

  try {
    const result = await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM Employee WHERE id=${employee.id} AND companyId=${session.companyId} FOR UPDATE`;
      const current = await tx.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId: employee.id, date } } });
      if ((current?.updatedAt.getTime() ?? 0) !== (before?.updatedAt.getTime() ?? 0)) throw new ApiError(409, "This day changed while you were editing; reload and try again");
      if (checkInAt) {
        const leave = await tx.leaveRequest.findFirst({
          where: { employeeId: employee.id, status: "APPROVED", startDate: { lte: date }, endDate: { gte: date } }, select: { id: true },
        });
        if (leave) throw new ApiError(409, "Approved leave exists for this day; cancel the leave before correcting attendance");
      }
      const paid = await tx.overtimeLog.findFirst({ where: { companyId: session.companyId, employeeId: employee.id, date, status: "PAID" }, select: { id: true } });
      if (paid) throw new ApiError(409, "Overtime for this day is already paid and cannot be changed");
      const grace = current?.appliedGraceMinutes ?? shift?.graceMinutes ?? settings.lateRules.graceMinutes;
      const day = await computeDay(tx, { companyId: session.companyId, employeeId: employee.id, date, shift, settings, checkInAt, checkOutAt, appliedGraceMinutes: grace });
      await tx.attendanceRecord.createMany({ data: [{ companyId: session.companyId, employeeId: employee.id, date, shiftTypeId: shift?.id }], skipDuplicates: true });
      const record = await tx.attendanceRecord.update({
        where: { employeeId_date: { employeeId: employee.id, date } },
        data: {
          checkInAt, checkOutAt, shiftTypeId: shift?.id ?? current?.shiftTypeId ?? null, appliedGraceMinutes: grace,
          status: input.status ?? day.status, lateMinutes: day.lateMinutes, earlyLeaveMinutes: day.earlyLeaveMinutes,
          workedMinutes: day.workedMinutes, otMinutes: day.otMinutes, source: "MANUAL", isRegularized: true,
          notes: `Corrected by HR: ${input.reason}`,
        },
      });
      await syncOvertime(tx, { companyId: session.companyId, employeeId: employee.id, date, shift, settings, computed: day.pair, reason: `Corrected by HR: ${input.reason}` });
      const closed = await tx.regularizationRequest.updateMany({
        where: { employeeId: employee.id, date, status: "PENDING" },
        data: { status: "CANCELLED", reviewerId: session.employeeId ?? null, reviewedAt: new Date(), reviewNote: `Closed: HR corrected this day directly (${input.reason})` },
      });
      const correction = await tx.attendanceCorrection.create({
        data: {
          companyId: session.companyId, employeeId: employee.id, date, attendanceId: record.id,
          beforeJson: (snapshot(current) ?? undefined) as Prisma.InputJsonObject | undefined,
          afterJson: snapshot(record) as Prisma.InputJsonObject,
          reason: input.reason, correctedById: session.sub,
        },
      });
      await writeAudit({
        companyId: session.companyId, userId: session.sub, action: "ATTENDANCE_CORRECTED", entity: "AttendanceRecord", entityId: record.id,
        meta: { correctionId: correction.id, reason: input.reason, before: snapshot(current), after: snapshot(record), regularizationsClosed: closed.count },
      }, tx);
      await notifyEmployee(tx, session.companyId, employee.id, {
        title: `Your attendance for ${input.date} was corrected by HR`,
        body: closed.count ? `${input.reason}. Your pending regularization for this day was closed.` : input.reason,
        link: "/attendance", type: "ATTENDANCE",
      });
      return { record, correction, regularizationsClosed: closed.count };
    });
    return Response.json(result, { status: 201 });
  } catch (error) {
    if (error instanceof ApiError) throw error;
    const readable = describeWriteRefusal(error);
    if (readable) return jsonError(readable, 409);
    logError("attendance-corrections", error, { employeeId: employee.id, date: input.date });
    throw error;
  }
});

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "attendance.correct", "PLANT");
  const url = new URL(req.url);
  const employeeId = url.searchParams.get("employeeId") || undefined;
  const dateText = url.searchParams.get("date");
  const month = url.searchParams.get("month");
  const from = url.searchParams.get("from");
  const to = url.searchParams.get("to");
  const date = dateText ? (dateOnlySchema.safeParse(dateText).success ? parseDateOnly(dateText) : null) : undefined;
  if (date === null) return jsonError("date must be YYYY-MM-DD");
  if (month && !monthSchema.safeParse(month).success) return jsonError("month must be YYYY-MM");
  const fromDate = from ? parseDateOnly(from) : null;
  const toDate = to ? parseDateOnly(to) : null;
  if ((from && !fromDate) || (to && !toDate)) return jsonError("from/to must be YYYY-MM-DD");
  const dateWhere: Prisma.DateTimeFilter | undefined = date
    ? { equals: date }
    : month ? { gte: parseDateOnly(`${month}-01`)!, lt: addCalendarDays(parseDateOnly(`${month}-01`)!, 32) }
    : fromDate || toDate ? { ...(fromDate ? { gte: fromDate } : {}), ...(toDate ? { lte: toDate } : {}) } : undefined;
  const scoped = { companyId: session.companyId, AND: [await scopedEmployeeWhere(session, scope)] };
  const allowed = await db.employee.findMany({ where: { ...scoped, ...(employeeId ? { id: employeeId } : {}) }, select: { id: true, employeeCode: true, firstName: true, lastName: true }, take: employeeId ? 1 : 50000 });
  if (employeeId && !allowed.length) throw new ApiError(404, "Employee not found");
  const byId = new Map(allowed.map((e) => [e.id, e]));
  let rows = await db.attendanceCorrection.findMany({
    where: { companyId: session.companyId, employeeId: employeeId ? employeeId : { in: [...byId.keys()] }, ...(dateWhere ? { date: dateWhere } : {}) },
    orderBy: { createdAt: "desc" },
    take: 300,
  });
  if (month) rows = rows.filter((r) => r.date.toISOString().startsWith(month));
  const users = await db.user.findMany({
    where: { companyId: session.companyId, id: { in: [...new Set(rows.map((r) => r.correctedById))] } },
    select: { id: true, email: true, employee: { select: { firstName: true, lastName: true } } },
  });
  const userById = new Map(users.map((u) => [u.id, u.employee ? `${u.employee.firstName} ${u.employee.lastName}` : u.email]));
  const current = employeeId && date
    ? await db.attendanceRecord.findUnique({ where: { employeeId_date: { employeeId, date } }, include: { shiftType: { select: { name: true, startTime: true, endTime: true } } } })
    : undefined;
  const settings = await getCompanySettings(session.companyId);
  const suspension = employeeId && date ? await suspensionOn(db, session.companyId, employeeId, date) : null;
  // The day's state for the form: a pending regularization (closed by a
  // correction) and a lock that refuses any change, so the form can say so.
  const pendingRegularization = employeeId && date
    ? await db.regularizationRequest.findFirst({ where: { employeeId, date, status: "PENDING" }, select: { id: true, checkInAt: true, checkOutAt: true, reason: true } })
    : null;
  const lockedMonth = employeeId && date ? await lockedAttendanceMonth(db, session.companyId, employeeId, date) : null;
  const locked = employeeId && date
    ? (lockedMonth ? attendanceLockedMessage(lockedMonth) : await isDateInLockedPayroll(session.companyId, date) ? PAYROLL_LOCKED_MESSAGE : null)
    : null;
  return Response.json({
    timezone: settings.timezone,
    current: current === undefined ? undefined : current && { ...snapshot(current), id: current.id, date: current.date, shift: current.shiftType },
    ...(employeeId && date ? { suspension: suspension && { caseNo: suspension.caseNo }, pendingRegularization, locked } : {}),
    corrections: rows.map((r) => {
      const e = byId.get(r.employeeId);
      return {
        id: r.id, date: r.date, createdAt: r.createdAt, reason: r.reason, before: r.beforeJson, after: r.afterJson, attendanceId: r.attendanceId,
        employee: e ? { id: e.id, code: e.employeeCode, name: `${e.firstName} ${e.lastName}` } : null,
        correctedBy: userById.get(r.correctedById) ?? "Unknown user",
      };
    }),
  });
});
