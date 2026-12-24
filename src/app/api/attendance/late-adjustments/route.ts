import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { getCompanySettings } from "@/lib/attendance";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { remainingLate } from "@/lib/payroll-inputs";
import { withTxRetry } from "@/lib/tx-retry";
import { monthEnd, monthStart } from "@/lib/utils";
import { validMonth } from "@/lib/validation";

const minutes = z.number().int().min(1).max(1440);
const submission = z.object({
  attendanceId: z.string().min(1),
  requestedMinutes: minutes,
  reason: z.string().trim().min(3).max(500),
});
const review = z.object({
  id: z.string().min(1),
  approvedMinutes: minutes.or(z.literal(0)),
  note: z.string().trim().min(3).max(500),
});
const shiftType = { select: { graceMinutes: true, name: true, startTime: true } };

/**
 * Late-minute adjustments: the employee asks for late minutes of a worked day
 * to be waived; a reviewer holding attendance.correct (ADMIN/HR by default,
 * within their plant access) decides.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const { companyId, employeeId } = session;
  const month = new URL(req.url).searchParams.get("month") ?? "";
  if (!validMonth(month)) return jsonError("Select a valid month");
  const scope = new URL(req.url).searchParams.get("self") === "1" || session.role === "CONTRACTOR" ? "NONE" : await permissionScope(session, "attendance.correct");
  const canReview = scope !== "NONE" && scope !== "OWN";
  const requests = await db.lateAdjustment.findMany({
    where: {
      attendance: { companyId, ...(canReview ? { employee: await scopedEmployeeWhere(session, scope) } : {}) },
      date: { gte: monthStart(month), lte: monthEnd(month) },
      ...(canReview ? {} : { employeeId: employeeId ?? "" }),
    },
    select: {
      id: true,
      date: true,
      reason: true,
      requestedMinutes: true,
      approvedMinutes: true,
      status: true,
      attendance: {
        select: {
          checkInAt: true,
          lateMinutes: true,
          shiftType,
          employeeId: true,
          employee: { select: { firstName: true, lastName: true, employeeCode: true } },
        },
      },
    },
    orderBy: { createdAt: "desc" },
  });
  return Response.json({
    requests: requests.map((r) => ({ ...r, canReview: canReview && r.attendance.employeeId !== employeeId })),
  });
});

export const POST = handle(async (req) => {
  const { companyId, employeeId, sub } = await requireAuth();
  if (!employeeId) return jsonError("Employee profile required", 403);
  const parsed = submission.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Provide the attendance record, positive whole minutes and a reason");
  const { attendanceId, requestedMinutes, reason } = parsed.data;
  const request = await withTxRetry(() => db.$transaction(
    async (tx) => {
      const settings = await getCompanySettings(companyId, tx);
      if (!settings.lateRules.allowRegularization) throw new ApiError(403, "Adjustments disabled");
      const row = await tx.attendanceRecord.findFirst({
        where: { id: attendanceId, employeeId, companyId },
        include: { shiftType },
      });
      if (!row) throw new ApiError(404, "Attendance not found");
      if (!row.checkOutAt || requestedMinutes > remainingLate(row, settings.lateRules.graceMinutes))
        throw new ApiError(409, "Check out first and request only remaining late minutes");
      const saved = await tx.lateAdjustment.create({
        data: { employeeId, date: row.date, requestedMinutes, reason },
      });
      await writeAudit(
        {
          companyId,
          userId: sub,
          entity: "LateAdjustment",
          entityId: saved.id,
          action: "LATE_REQUESTED",
          meta: parsed.data,
        },
        tx,
      );
      const users = await tx.user.findMany({
        where: { companyId, isActive: true, role: { in: ["ADMIN", "HR"] } },
        select: { id: true },
      });
      if (users.length)
        await tx.notification.createMany({
          data: users.map((u) => ({
            userId: u.id,
            title: `Late adjustment requested for ${row.date.toISOString().slice(0, 10)}`,
            type: "ATTENDANCE",
            link: "/attendance",
          })),
        });
      return saved;
    },
    { isolationLevel: "Serializable" },
  ));
  return Response.json({ request }, { status: 201 });
});

export const PATCH = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "attendance.correct", "PLANT");
  const { companyId, employeeId, sub } = session;
  const parsed = review.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Enter approved minutes (zero to reject) and a review note");
  const { id, approvedMinutes, note } = parsed.data;
  const reviewable = await scopedEmployeeWhere(session, scope);
  await withTxRetry(() => db.$transaction(
    async (tx) => {
      const request = await tx.lateAdjustment.findFirst({
        where: { id, attendance: { companyId, employee: reviewable } },
        include: { attendance: { include: { shiftType } } },
      });
      if (!request) throw new ApiError(404, "Request not found");
      if (request.employeeId === employeeId) throw new ApiError(403, "Another reviewer is required");
      const row = request.attendance;
      const settings = await getCompanySettings(companyId, tx);
      const remaining = remainingLate(row, settings.lateRules.graceMinutes);
      if (approvedMinutes > Math.min(request.requestedMinutes, remaining))
        throw new ApiError(409, "Minutes exceed the remaining request");
      const status = approvedMinutes ? "APPROVED" : "REJECTED";
      const claim = await tx.lateAdjustment.updateMany({
        where: { id, status: "PENDING" },
        data: { approvedMinutes, status, reviewNote: note, reviewedAt: new Date(), reviewerId: sub },
      });
      if (!claim.count) throw new ApiError(409, "Already reviewed");
      if (approvedMinutes)
        await tx.attendanceRecord.update({
          where: { id: row.id },
          data: {
            adjustedMinutes: { increment: approvedMinutes },
            ...(row.status === "LATE" && remaining === approvedMinutes ? { status: "PRESENT" } : {}),
          },
        });
      await writeAudit(
        {
          companyId,
          userId: sub,
          entity: "LateAdjustment",
          entityId: id,
          action: `LATE_${status}`,
          meta: { before: remaining, after: remaining - approvedMinutes, note, approvedMinutes },
        },
        tx,
      );
    },
    { isolationLevel: "Serializable" },
  ));
  return Response.json({ ok: true });
});
