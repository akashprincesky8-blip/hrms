import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { computePunchPair, getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { suspensionOn, SUSPENDED_MESSAGE, syncOvertime } from "@/lib/punch-log";
import { inOvernightTail, parseHHMM } from "@/lib/rules";
import { dateOnlySchema } from "@/lib/validation";
import { addCalendarDays, monthStart, parseDateOnly, zonedDateTimeToUtc } from "@/lib/utils";
import { notifyApprovers, writeAudit } from "@/lib/audit";
import { notifyEmployee, notifyRequestApprovers } from "@/lib/notify";
import { withTxRetry } from "@/lib/tx-retry";

/**
 * Regularization: an employee asks for a day's punches to be set; a reviewer
 * holding attendance.correct (ADMIN/HR by default, within their plant access)
 * approves or rejects. A day of disciplinary suspension cannot be
 * regularized: the employee was barred from work and payroll pays the
 * suspension (subsistence) instead.
 */
export const GET = handle(async (req:Request) => {
  const session = await requireAuth();
  const scope = new URL(req.url).searchParams.get("self") === "1" || session.role === "CONTRACTOR" ? "NONE" : await permissionScope(session, "attendance.correct");
  const isApprover = scope !== "NONE" && scope !== "OWN";
  const own = { employeeId: session.employeeId ?? "" };
  // Approvers get everyone else's pending queue (within their scope) plus
  // their own requests in every status (their own are reviewed by someone
  // else, never by them).
  const requests = await db.regularizationRequest.findMany({
    where: isApprover
      ? { OR: [{ employee: { companyId: session.companyId, AND: [await scopedEmployeeWhere(session, scope)] }, status: "PENDING", NOT: own }, own] }
      : own,
    include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
    orderBy: { createdAt: "desc" }, take: 200,
  });
  return Response.json({ requests: requests.map(r => {
    const mine = r.employeeId === session.employeeId;
    const row = { ...r, own: mine, canReview: isApprover && !mine && r.status === "PENDING" };
    return isApprover && !mine ? row : { ...row, reviewNote: undefined, reviewerId: undefined };
  }), isApprover });
});

const createSchema = z.object({
  date: dateOnlySchema,
  checkIn: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  checkOut: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  reason: z.string().min(3).max(500),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid regularization request"));
  const input = parsed.data;
  const settings = await getCompanySettings(session.companyId);
  if (!settings.lateRules.allowRegularization) {
    return jsonError("Regularization requests are disabled for this company", 403);
  }
  const date = parseDateOnly(input.date)!;
  if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  if (input.checkIn === input.checkOut) return jsonError("Check-in and check-out cannot be identical");
  const shift = await resolveShift(session.companyId, session.employeeId, date);
  const afterMidnight = inOvernightTail(shift, parseHHMM(input.checkIn));
  const punchDate = afterMidnight ? addCalendarDays(date,1).toISOString().slice(0,10) : input.date;
  const checkInAt = zonedDateTimeToUtc(punchDate, input.checkIn, settings.timezone)!;
  let checkOutAt = zonedDateTimeToUtc(punchDate, input.checkOut, settings.timezone)!;
  if (checkOutAt <= checkInAt) {
    if (afterMidnight) return jsonError("Check-out must follow the overnight check-in");
    const nextDate = addCalendarDays(date, 1).toISOString().slice(0, 10);
    checkOutAt = zonedDateTimeToUtc(nextDate, input.checkOut, settings.timezone)!;
  }
  if ((checkOutAt.getTime() - checkInAt.getTime()) > 24 * 60 * 60 * 1000) return jsonError("A shift cannot exceed 24 hours");
  if (checkOutAt.getTime() > Date.now()) return jsonError("Regularization is only for punches that already happened; the check-out time is in the future");
  const employee = await db.employee.findUnique({ where: { id: session.employeeId }, select: { dateOfJoining: true } });
  if (employee && date < employee.dateOfJoining) return jsonError("The date is before your date of joining");
  const suspended = await suspensionOn(db, session.companyId, session.employeeId, date);
  if (suspended) return jsonError(`${SUSPENDED_MESSAGE} (case ${suspended.caseNo}); a suspension day cannot be regularized`, 409);

  const request = await withTxRetry(() => db.$transaction(async tx => {
    const existing = await tx.regularizationRequest.findUnique({ where: {employeeId_date: {employeeId: session.employeeId!,date}} });
    // A decided request is history: an approved correction must not be
    // silently reopened. Only a pending request (edit) or a rejected one
    // (try again) can be resubmitted for the same date.
    if (existing && existing.status !== "PENDING" && existing.status !== "REJECTED") {
      throw new ApiError(409, `A regularization for ${input.date} was already ${existing.status.toLowerCase()}; ask HR to correct the attendance if it is still wrong`);
    }
    const saved = await tx.regularizationRequest.upsert({
    where: { employeeId_date: { employeeId: session.employeeId!, date } },
    create: { employeeId: session.employeeId!, date, checkInAt, checkOutAt, reason: input.reason },
    update: { revision: {increment: 1}, createdAt: new Date(), checkInAt, checkOutAt, reason: input.reason, status: "PENDING", reviewerId: null, reviewedAt: null, reviewNote: null },
  });
    await writeAudit({companyId:session.companyId,userId:session.sub,entity:"RegularizationRequest",entityId:saved.id,action:"REGULARIZATION_SUBMITTED",
      meta: JSON.parse(JSON.stringify({before:existing,after:saved}))},tx);
    // Regularizations are reviewed by HR/administrators only (see PATCH).
    await notifyRequestApprovers(tx, session.companyId, session.employeeId!, {
      title: `${session.name} requested an attendance correction for ${input.date}`,
      link: "/attendance", type: "APPROVAL",
    }, { managers: false });
    return saved;
  }, {isolationLevel:"Serializable"}));
  return Response.json({ request }, { status: 201 });
});

const reviewSchema = z.object({ revision: z.number().int().positive().default(1), id: z.string().min(1), status: z.enum(["APPROVED", "REJECTED"]), note: z.string().max(500).optional() });

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "attendance.correct", "PLANT");
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");
  const { id, status, note } = parsed.data;
  const request = await db.regularizationRequest.findFirst({
    where: { id, employee: { companyId: session.companyId, AND: [await scopedEmployeeWhere(session, scope)] } },
    include: { employee: { select: { firstName: true, lastName: true } } },
  });
  if (!request) return jsonError("Request not found", 404);
  if (request.revision !== parsed.data.revision) return jsonError("This request changed; reload before reviewing",409);
  if (request.status !== "PENDING") return jsonError("This request was already reviewed", 409);
  if (request.employeeId === session.employeeId) return jsonError("Your own request has to be reviewed by someone else", 403);
  if (await isDateInLockedPayroll(session.companyId, request.date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  if (status === "APPROVED") {
    const suspended = await suspensionOn(db, session.companyId, request.employeeId, request.date);
    if (suspended) return jsonError(`The employee is under suspension on this date (case ${suspended.caseNo}); a suspension day cannot be regularized. Reject the request instead.`, 409);
  }

  const settings = await getCompanySettings(session.companyId);
  const shift = status === "APPROVED" ? await resolveShift(session.companyId, request.employeeId, request.date) : null;
  const priorLateCount = status === "APPROVED" ? await db.attendanceRecord.count({
    where: {
      employeeId: request.employeeId, companyId: session.companyId, status: "LATE",
      date: { gte: monthStart(request.date.toISOString().slice(0, 7)), lt: request.date },
    },
  }) : 0;
  const passes = await db.gatePass.findMany({where:{employeeId:request.employeeId,date:request.date,status:{in:["PENDING","APPROVED"]}}});
  if(status==="APPROVED"&&passes.some(p=>!p.exitAt||!p.returnAt||p.exitAt<request.checkInAt||p.returnAt>request.checkOutAt))throw new ApiError(409,"Corrected punches must contain all completed gate passes");
  const computed = status === "APPROVED" ? await computePunchPair({
    companyId: session.companyId, employeeId: request.employeeId, date: request.date,
    unpaidMinutes:passes.reduce((sum,p)=>sum+(p.paid?0:p.minutes),0),shift, checkInAt: request.checkInAt, checkOutAt: request.checkOutAt,
    settings, existingLateCountThisMonth: priorLateCount,
  }) : null;

  const result = await db.$transaction(async (tx) => {
    const claimed = await tx.regularizationRequest.updateMany({
      where: { id, revision: parsed.data.revision, status: "PENDING", employee: { companyId: session.companyId } },
      data: { status, reviewerId: session.employeeId, reviewedAt: new Date(), reviewNote: note },
    });
    if (claimed.count !== 1) throw new ApiError(409, "This request was already reviewed");
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: `REGULARIZATION_${status}`, entity: "RegularizationRequest", entityId: id, meta: {revision:request.revision, reason:request.reason, note:note ?? null, checkIn:request.checkInAt.toISOString(),checkOut:request.checkOutAt.toISOString()} }, tx);
    await notifyEmployee(tx, session.companyId, request.employeeId, {
      title: `Attendance correction for ${request.date.toISOString().slice(0, 10)} ${status === "APPROVED" ? "approved" : "rejected"}`,
      body: note ?? null, link: "/attendance", type: "ATTENDANCE",
    });
    if (!computed) return { record: null };

    // Reject overlaps with full- or half-day approved leave. The request
    // update above takes the period guard lock before this check.
    const approvedLeave = await tx.leaveRequest.findFirst({
      where: { employeeId: request.employeeId, employee: { companyId: session.companyId }, status: "APPROVED", startDate: { lte: request.date }, endDate: { gte: request.date } },
      select: { id: true },
    });
    if (approvedLeave) throw new ApiError(409, "Approved leave exists for this date; cancel it before regularizing attendance");

    const before = await tx.attendanceRecord.findUnique({where:{employeeId_date:{employeeId:request.employeeId,date:request.date}}});
    if (before?.adjustedMinutes || await tx.lateAdjustment.count({where:{employeeId:request.employeeId,date:request.date,status:"PENDING"}})) {
      throw new ApiError(409,"Resolve conflicting late adjustments before correcting punches");
    }
    // Claim the attendance row without overwriting approved leave. This is
    // checked atomically against the current attendance row.
    await tx.attendanceRecord.createMany({
      data: [{ companyId: session.companyId, employeeId: request.employeeId, date: request.date }],
      skipDuplicates: true,
    });
    const site=await tx.siteAssignment.findUnique({where:{employeeId_date:{employeeId:request.employeeId,date:request.date}}});
    const attendance = await tx.attendanceRecord.updateMany({
      where: { companyId: session.companyId, employeeId: request.employeeId, date: request.date, status: { not: "ON_LEAVE" } },
      data: {
        siteAssignmentId:site?.id,shiftTypeId: shift?.id, checkInAt: request.checkInAt, checkOutAt: request.checkOutAt,
        appliedGraceMinutes: shift?.graceMinutes ?? settings.lateRules.graceMinutes, source: "MANUAL", status: computed.status, lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes, workedMinutes: computed.workedMinutes,
        otMinutes: computed.otMinutes, isRegularized: true, notes: `Regularized: ${request.reason}`,
      },
    });
    if (attendance.count !== 1) throw new ApiError(409, "Approved leave exists for this date; cancel it before regularizing attendance");
    const record = await tx.attendanceRecord.findUniqueOrThrow({
      where: { employeeId_date: { employeeId: request.employeeId, date: request.date } },
    });
    const snapshot = (r: typeof record | null) => r && ({ checkIn: r.checkInAt?.toISOString() ?? null, checkOut: r.checkOutAt?.toISOString() ?? null,
      status:r.status, late:r.lateMinutes, worked:r.workedMinutes, overtime:r.otMinutes, shift:r.shiftTypeId, early:r.earlyLeaveMinutes, source:r.source });
    await writeAudit({companyId:session.companyId,userId:session.sub,action:"ATTENDANCE_CORRECTED",entity:"AttendanceRecord",entityId:record.id,
      meta:{requestId:id,revision:request.revision,before:snapshot(before),after:snapshot(record)}},tx);
    const paidOvertime = await tx.overtimeLog.findFirst({
      where: { companyId: session.companyId, employeeId: request.employeeId, date: request.date, status: "PAID" },
      select: { id: true },
    });
    if (paidOvertime) throw new ApiError(409, "Paid overtime cannot be changed by regularization");
    // The day's overtime follows the regularized punches exactly as at
    // checkout: a pre-approved request is filled in (up to its approved
    // minutes), an approved hour extension stays final, auto-detected OT is
    // drafted or approved per policy, and stale auto OT is cleared.
    await syncOvertime(tx, {
      companyId: session.companyId, employeeId: request.employeeId, date: request.date, shift, settings,
      computed, reason: `Regularized: ${request.reason}`,
    });
    if (computed.isEscalation) {
      await notifyApprovers(session.companyId, {
      title: "Late-arrival escalation",
      body: `${request.employee.firstName} ${request.employee.lastName} reached ${priorLateCount + 1} late marks after regularization.`,
      link: "/reports", type: "ATTENDANCE", employeeId: request.employeeId,
      }, tx);
    }
    return { record };
  });
  const updated = await db.regularizationRequest.findUnique({ where: { id } });
  return Response.json({ request: updated, record: result.record });
});
