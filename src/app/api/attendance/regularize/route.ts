import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { computePunchPair, getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { dateOnlySchema } from "@/lib/validation";
import { addCalendarDays, monthStart, parseDateOnly, zonedDateTimeToUtc } from "@/lib/utils";
import { notifyApprovers, writeAudit } from "@/lib/audit";

export const GET = handle(async () => {
  const session = await requireAuth();
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const requests = await db.regularizationRequest.findMany({
    where: isApprover
      ? { employee: { companyId: session.companyId }, status: "PENDING" }
      : { employeeId: session.employeeId ?? "" },
    include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } } },
    orderBy: { createdAt: "desc" }, take: 200,
  });
  return Response.json({ requests, isApprover });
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
  const checkInAt = zonedDateTimeToUtc(input.date, input.checkIn, settings.timezone)!;
  let checkOutAt = zonedDateTimeToUtc(input.date, input.checkOut, settings.timezone)!;
  if (checkOutAt <= checkInAt) {
    const nextDate = addCalendarDays(date, 1).toISOString().slice(0, 10);
    checkOutAt = zonedDateTimeToUtc(nextDate, input.checkOut, settings.timezone)!;
  }
  if ((checkOutAt.getTime() - checkInAt.getTime()) > 24 * 60 * 60 * 1000) return jsonError("A shift cannot exceed 24 hours");
  if (checkOutAt.getTime() > Date.now()) return jsonError("Regularization is only for punches that already happened; the check-out time is in the future");
  const employee = await db.employee.findUnique({ where: { id: session.employeeId }, select: { dateOfJoining: true } });
  if (employee && date < employee.dateOfJoining) return jsonError("The date is before your date of joining");

  const request = await db.regularizationRequest.upsert({
    where: { employeeId_date: { employeeId: session.employeeId, date } },
    create: { employeeId: session.employeeId, date, checkInAt, checkOutAt, reason: input.reason },
    update: { checkInAt, checkOutAt, reason: input.reason, status: "PENDING", reviewerId: null, reviewedAt: null, reviewNote: null },
  });
  return Response.json({ request }, { status: 201 });
});

const reviewSchema = z.object({ id: z.string().min(1), status: z.enum(["APPROVED", "REJECTED"]), note: z.string().max(500).optional() });

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");
  const { id, status, note } = parsed.data;
  const request = await db.regularizationRequest.findFirst({
    where: { id, employee: { companyId: session.companyId } },
    include: { employee: { select: { firstName: true, lastName: true } } },
  });
  if (!request) return jsonError("Request not found", 404);
  if (request.status !== "PENDING") return jsonError("This request was already reviewed", 409);
  if (request.employeeId === session.employeeId && session.role !== "ADMIN") return jsonError("Your own request has to be reviewed by someone else", 403);
  if (await isDateInLockedPayroll(session.companyId, request.date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);

  const settings = await getCompanySettings(session.companyId);
  const shift = status === "APPROVED" ? await resolveShift(session.companyId, request.employeeId, request.date) : null;
  const priorLateCount = status === "APPROVED" ? await db.attendanceRecord.count({
    where: {
      employeeId: request.employeeId, companyId: session.companyId, status: "LATE",
      date: { gte: monthStart(request.date.toISOString().slice(0, 7)), lt: request.date },
    },
  }) : 0;
  const computed = status === "APPROVED" ? await computePunchPair({
    companyId: session.companyId, employeeId: request.employeeId, date: request.date,
    shift, checkInAt: request.checkInAt, checkOutAt: request.checkOutAt,
    settings, existingLateCountThisMonth: priorLateCount,
  }) : null;

  const result = await db.$transaction(async (tx) => {
    const claimed = await tx.regularizationRequest.updateMany({
      where: { id, status: "PENDING", employee: { companyId: session.companyId } },
      data: { status, reviewerId: session.employeeId, reviewedAt: new Date(), reviewNote: note },
    });
    if (claimed.count !== 1) throw new ApiError(409, "This request was already reviewed");
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: `REGULARIZATION_${status}`, entity: "RegularizationRequest", entityId: id }, tx);
    if (!computed) return { record: null };

    // Reject overlaps with full- or half-day approved leave. The request
    // update above takes the period guard lock before this check.
    const approvedLeave = await tx.leaveRequest.findFirst({
      where: { employeeId: request.employeeId, employee: { companyId: session.companyId }, status: "APPROVED", startDate: { lte: request.date }, endDate: { gte: request.date } },
      select: { id: true },
    });
    if (approvedLeave) throw new ApiError(409, "Approved leave exists for this date; cancel it before regularizing attendance");

    // Claim the attendance row without overwriting approved leave. This is
    // checked atomically against the current attendance row.
    await tx.attendanceRecord.createMany({
      data: [{ companyId: session.companyId, employeeId: request.employeeId, date: request.date }],
      skipDuplicates: true,
    });
    const attendance = await tx.attendanceRecord.updateMany({
      where: { companyId: session.companyId, employeeId: request.employeeId, date: request.date, status: { not: "ON_LEAVE" } },
      data: {
        shiftTypeId: shift?.id, checkInAt: request.checkInAt, checkOutAt: request.checkOutAt,
        source: "MANUAL", status: computed.status, lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes, workedMinutes: computed.workedMinutes,
        otMinutes: computed.otMinutes, isRegularized: true, notes: `Regularized: ${request.reason}`,
      },
    });
    if (attendance.count !== 1) throw new ApiError(409, "Approved leave exists for this date; cancel it before regularizing attendance");
    const record = await tx.attendanceRecord.findUniqueOrThrow({
      where: { employeeId_date: { employeeId: request.employeeId, date: request.date } },
    });
    const paidOvertime = await tx.overtimeLog.findFirst({
      where: { companyId: session.companyId, employeeId: request.employeeId, date: request.date, status: "PAID" },
      select: { id: true },
    });
    if (paidOvertime) throw new ApiError(409, "Paid overtime cannot be changed by regularization");
    if (computed.otMinutes > 0) {
      const approved = !settings.otRules.requirePreApproval;
      await tx.overtimeLog.upsert({
        where: { employeeId_date: { employeeId: request.employeeId, date: request.date } },
        create: {
          companyId: session.companyId, employeeId: request.employeeId, date: request.date,
          shiftTypeId: shift?.id, otType: computed.otType ?? "WEEKDAY", actualMinutes: computed.otMinutes,
          multiplier: computed.otMultiplier, status: approved ? "APPROVED" : "AUTO_DRAFT",
          approvedAt: approved ? new Date() : null,
        },
        update: {
          actualMinutes: computed.otMinutes, otType: computed.otType ?? "WEEKDAY", multiplier: computed.otMultiplier,
          status: approved ? "APPROVED" : "AUTO_DRAFT", approvedAt: approved ? new Date() : null,
          approvedById: null, payslipId: null,
        },
      });
    } else {
      // Regularized hours carry no OT: clear any OT log an earlier
      // computation created for this day so payroll cannot pay stale OT.
      await tx.overtimeLog.deleteMany({
        where: { employeeId: request.employeeId, date: request.date, status: { not: "PAID" } },
      });
    }
    if (computed.isEscalation) {
      await notifyApprovers(session.companyId, {
      title: "Late-arrival escalation",
      body: `${request.employee.firstName} ${request.employee.lastName} reached ${priorLateCount + 1} late marks after regularization.`,
      link: "/reports", type: "ATTENDANCE",
      }, tx);
    }
    return { record };
  });
  const updated = await db.regularizationRequest.findUnique({ where: { id } });
  return Response.json({ request: updated, record: result.record });
});
