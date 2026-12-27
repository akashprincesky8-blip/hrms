import { leaveCalendar } from "@/lib/workforce";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isRangeInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { notifyEmployee } from "@/lib/notify";
import { chargeableLeaveDays, consumeCompOffCredits, recomputeCarryForward, releaseCompOffCredits } from "@/lib/leave";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { allOf, approverEmployeeWhere, scopedEmployeeWhere } from "@/lib/plant-scope";
import { withTxRetry } from "@/lib/tx-retry";
import { dateOnlyInTimeZone } from "@/lib/utils";

type Ctx = { params: Promise<{ id: string }> };
const reviewSchema = z.object({ status: z.enum(["APPROVED", "REJECTED", "CANCELLED"]), note: z.string().max(500).optional() });
const iso = (d: Date) => d.toISOString().slice(0, 10);

/**
 * PATCH /api/leave/requests/:id — approve / reject (leave.approve), cancel
 * your own pending request, or reverse approved leave (HR / admin).
 * Approvers only reach requests of employees in their leave.approve scope
 * and plants; anyone else only their own.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");
  const { status, note } = parsed.data;

  const approveScope = await permissionScope(session, "leave.approve");
  const isApprover = approveScope !== "NONE";
  const me = session.employeeId ?? "";
  const scoped: Prisma.EmployeeWhereInput = isApprover
    ? allOf(await approverEmployeeWhere(session), await scopedEmployeeWhere(session, approveScope))
    : { id: { in: [] } };
  const visible: Prisma.LeaveRequestWhereInput = {
    id, employee: { companyId: session.companyId },
    OR: [{ employeeId: me }, { employee: { companyId: session.companyId, ...scoped } }],
  };

  const request = await db.leaveRequest.findFirst({ where: visible, include: { leaveType: true } });
  if (!request) return jsonError("Leave request not found", 404);
  const reversing = request.status === "APPROVED" && status === "CANCELLED";
  if (request.status !== "PENDING" && !reversing) return jsonError("This request was already reviewed", 409);
  if (reversing && !["ADMIN", "HR"].includes(session.role)) return jsonError("Only HR or an administrator can reverse approved leave", 403);
  if (await isRangeInLockedPayroll(session.companyId, request.startDate, request.endDate)) {
    return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  }

  const isOwner = session.employeeId === request.employeeId;
  if (!isOwner || status !== "CANCELLED") {
    if (!isApprover && !isOwner) return jsonError("Leave request not found", 404);
    if (!isApprover) return jsonError("You can only cancel your own pending request", 403);
    // Deciding (or reversing) needs leave.approve over this employee.
    await requirePermission(session, "leave.approve");
  }
  // Conflict of interest: managers and HR cannot decide their own leave.
  if (isOwner && status !== "CANCELLED") return jsonError("Your own request has to be reviewed by someone else", 403);
  if (!reversing && isApprover && status === "CANCELLED" && !isOwner) return jsonError("Approvers should reject, not cancel, a request");
  // A leave type that needs a document is approved with it; HR / admin may record why it is missing.
  if (status === "APPROVED" && request.leaveType.requiresDocument && !request.attachmentUrl) {
    if (!["ADMIN", "HR"].includes(session.role)) return jsonError(`${request.leaveType.name} needs a supporting document before approval; ask HR to approve it`, 409);
    if (!note?.trim()) return jsonError("No document is attached: add a note saying why you are approving without it", 400);
  }

  const settings = await getCompanySettings(session.companyId);
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const calendar = status === "APPROVED" ? await leaveCalendar(session.companyId, request.employeeId, request.startDate, request.endDate, settings.weekOffDay) : [];
  if (status === "APPROVED" && chargeableLeaveDays(calendar, { sandwichRule: request.leaveType.sandwichRule, isHalfDay: request.isHalfDay }) !== Number(request.days)) {
    return jsonError("Roster changed; resubmit leave for the updated calendar", 409);
  }
  const attendanceDays = request.isHalfDay ? [] : calendar;
  const approvalNote = request.isHalfDay
    ? `Approved half-day ${request.leaveType.name}: ${request.reason}`
    : `Approved ${request.leaveType.name}: ${request.reason}`;

  await withTxRetry(() => db.$transaction(async (tx) => {
    const claimed = await tx.leaveRequest.updateMany({
      where: { id, status: reversing ? "APPROVED" : "PENDING", employee: { companyId: session.companyId } },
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
    // Never leave a negative reservation behind (e.g. a request created before
    // its balance row existed): pending is what open requests hold, at least 0.
    await tx.leaveBalance.updateMany({ where: { id: balance.id, pending: { lt: 0 } }, data: { pending: 0 } });
    // Comp-off: approved leave draws on the oldest credits; a reversal gives them back.
    if (status === "APPROVED") {
      await consumeCompOffCredits(tx, request.employeeId, request.leaveTypeId, Number(request.days), year, request.leaveType.isCarryForward);
    } else if (reversing) {
      await releaseCompOffCredits(tx, request.employeeId, request.leaveTypeId, Number(request.days), year, request.leaveType.isCarryForward);
    }
    await recomputeCarryForward(tx, request.employeeId, request.leaveTypeId, year, today);

    if (reversing) {
      // Remove only untouched rows this approval created (or converted from
      // an automatic absence). Worked or manually edited attendance must be
      // preserved for HR to reconcile.
      await tx.attendanceRecord.deleteMany({ where: {
        companyId: session.companyId, employeeId: request.employeeId,
        date: { gte: request.startDate, lte: request.endDate },
        status: request.isHalfDay ? "HALF_DAY" : "ON_LEAVE", notes: approvalNote,
        checkInAt: null, checkOutAt: null, workedMinutes: 0, isRegularized: false,
      } });
    }

    if (status === "APPROVED") {
      const leaveDates = request.isHalfDay ? [request.startDate] : attendanceDays;
      const leaveStatus = request.isHalfDay ? "HALF_DAY" as const : "ON_LEAVE" as const;
      // An automatic absence (no punch, not entered by hand) on a leave day
      // becomes leave, so it is not also loss of pay. An absence HR entered
      // by hand is a decision to reconcile first. A punched day stays as it
      // is (worked time is never overwritten).
      const absences = leaveDates.length ? await tx.attendanceRecord.findMany({
        where: { companyId: session.companyId, employeeId: request.employeeId, date: { in: leaveDates }, status: "ABSENT", checkInAt: null },
        select: { id: true, date: true, source: true },
      }) : [];
      const manual = absences.filter((row) => row.source === "MANUAL");
      if (manual.length) {
        throw new ApiError(409, `Attendance on ${manual.map((row) => iso(row.date)).sort().join(", ")} was marked absent by hand; correct it before approving this leave`);
      }
      if (absences.length) {
        await tx.attendanceRecord.updateMany({
          where: { id: { in: absences.map((row) => row.id) }, status: "ABSENT", checkInAt: null, source: { not: "MANUAL" } },
          data: { status: leaveStatus, notes: approvalNote },
        });
      }
      // Never overwrite a worked/punched day. Conflicts remain visible for HR to resolve.
      if (leaveDates.length) {
        await tx.attendanceRecord.createMany({
          data: leaveDates.map((date) => ({ companyId: session.companyId, employeeId: request.employeeId, date, status: leaveStatus, notes: approvalNote })),
          skipDuplicates: true,
        });
      }
    }
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: `LEAVE_${status}`,
      entity: "LeaveRequest", entityId: id, metaJson: { employeeId: request.employeeId, days: Number(request.days) } } });
    // Someone else decided (or reversed) the request: tell the employee.
    if (!isOwner) {
      const start = iso(request.startDate), end = iso(request.endDate);
      await notifyEmployee(tx, session.companyId, request.employeeId, {
        title: `Your ${request.leaveType.name} ${reversing ? "was cancelled" : status === "APPROVED" ? "was approved" : "was rejected"}`,
        body: `${start === end ? start : `${start} to ${end}`}${note ? ` · ${note}` : ""}`,
        link: "/leave", type: "LEAVE",
      });
    }
  }));
  const updated = await db.leaveRequest.findUnique({ where: { id }, include: { leaveType: true } });
  return Response.json({ request: updated });
});
