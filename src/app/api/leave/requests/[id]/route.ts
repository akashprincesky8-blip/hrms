import { teamScope, leaveCalendar } from "@/lib/workforce";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isRangeInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { notifyEmployee } from "@/lib/notify";


type Ctx = { params: Promise<{ id: string }> };
const reviewSchema = z.object({ status: z.enum(["APPROVED", "REJECTED", "CANCELLED"]), note: z.string().max(500).optional() });

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");
  const { status, note } = parsed.data;

  const request = await db.leaveRequest.findFirst({
    where: { id, employee: { companyId: session.companyId, AND: teamScope(session) } },
    include: { leaveType: true },
  });
  if (!request) return jsonError("Leave request not found", 404);
  const reversing = request.status === "APPROVED" && status === "CANCELLED";
  if (request.status !== "PENDING" && !reversing) return jsonError("This request was already reviewed", 409);
  if (reversing && !["ADMIN", "HR"].includes(session.role)) return jsonError("Only HR or an administrator can reverse approved leave", 403);
  if (await isRangeInLockedPayroll(session.companyId, request.startDate, request.endDate)) {
    return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  }

  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const isOwner = session.employeeId === request.employeeId;
  if (!isApprover && (!isOwner || status !== "CANCELLED")) {
    return jsonError("You can only cancel your own pending request", 403);
  }
  // Conflict of interest: managers and HR cannot decide their own leave.
  if (isOwner && status !== "CANCELLED") return jsonError("Your own request has to be reviewed by someone else", 403);
  if (!reversing && isApprover && status === "CANCELLED" && !isOwner) return jsonError("Approvers should reject, not cancel, a request");

  const settings = await getCompanySettings(session.companyId);
  const calendar = status === "APPROVED" ? await leaveCalendar(session.companyId,request.employeeId,request.startDate,request.endDate,settings.weekOffDay) : [];
  if (status === "APPROVED" && calendar.length !== (request.isHalfDay ? 1 : Number(request.days))) return jsonError("Roster changed; resubmit leave for the updated calendar",409);
  const attendanceDays = request.isHalfDay ? [] : calendar;

  await db.$transaction(async (tx) => {
    const claimed = await tx.leaveRequest.updateMany({
      where: { id, status: reversing ? "APPROVED" : "PENDING", employee: { companyId: session.companyId, AND: teamScope(session) } },
      data: { status, reviewerId: session.employeeId, reviewedAt: new Date(), reviewNote: note },
    });
    if (claimed.count !== 1) throw new ApiError(409, "This request was already reviewed");

    const year = request.startDate.getUTCFullYear();
    const balance = await tx.leaveBalance.findUnique({
      where: { employeeId_leaveTypeId_year: { employeeId: request.employeeId, leaveTypeId: request.leaveTypeId, year } },
    });
    if (!balance) throw new ApiError(409, "Leave balance is missing; repair it before reviewing this request");
    await tx.leaveBalance.update({
      where: { id: balance.id },
      data: reversing ? { used: { decrement: request.days } } : status === "APPROVED"
        ? { pending: { decrement: request.days }, used: { increment: request.days } }
        : { pending: { decrement: request.days } },
    });

    if (reversing) {
      // Remove only untouched rows this approval created. Worked or manually
      // edited attendance must be preserved for HR to reconcile.
      const approvalNote = request.isHalfDay
        ? `Approved half-day ${request.leaveType.name}: ${request.reason}`
        : `Approved ${request.leaveType.name}: ${request.reason}`;
      await tx.attendanceRecord.deleteMany({ where: {
        companyId: session.companyId, employeeId: request.employeeId,
        date: { gte: request.startDate, lte: request.endDate },
        status: request.isHalfDay ? "HALF_DAY" : "ON_LEAVE", notes: approvalNote,
        checkInAt: null, checkOutAt: null, workedMinutes: 0, isRegularized: false,
      } });
    }

    // Never overwrite a worked/punched day. Conflicts remain visible for HR to resolve.
    if (attendanceDays.length) {
      await tx.attendanceRecord.createMany({
        data: attendanceDays.map((date) => ({
          companyId: session.companyId, employeeId: request.employeeId, date,
          status: "ON_LEAVE" as const, notes: `Approved ${request.leaveType.name}: ${request.reason}`,
        })),
        skipDuplicates: true,
      });
    } else if (status === "APPROVED" && request.isHalfDay) {
      await tx.attendanceRecord.createMany({
        data: [{
          companyId: session.companyId, employeeId: request.employeeId, date: request.startDate,
          status: "HALF_DAY", notes: `Approved half-day ${request.leaveType.name}: ${request.reason}`,
        }],
        skipDuplicates: true,
      });
    }
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: `LEAVE_${status}`,
      entity: "LeaveRequest", entityId: id, metaJson: { employeeId: request.employeeId, days: Number(request.days) } } });
    // Someone else decided (or reversed) the request: tell the employee.
    if (!isOwner) {
      const start = request.startDate.toISOString().slice(0, 10), end = request.endDate.toISOString().slice(0, 10);
      await notifyEmployee(tx, session.companyId, request.employeeId, {
        title: `Your ${request.leaveType.name} ${reversing ? "was cancelled" : status === "APPROVED" ? "was approved" : "was rejected"}`,
        body: `${start === end ? start : `${start} to ${end}`}${note ? ` · ${note}` : ""}`,
        link: "/leave", type: "LEAVE",
      });
    }
  });
  const updated = await db.leaveRequest.findUnique({ where: { id }, include: { leaveType: true } });
  return Response.json({ request: updated });
});
