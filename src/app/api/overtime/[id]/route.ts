import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { assertAttendanceOpen } from "@/lib/attendance-lock";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { roundTo } from "@/lib/rules";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee } from "@/lib/notify";
import { withTxRetry } from "@/lib/tx-retry";
import { overtimeCapRemaining, overtimeRate } from "../_lib";

type Ctx = { params: Promise<{ id: string }> };
const reviewSchema = z.object({
  status: z.enum(["APPROVED", "REJECTED"]),
  actualMinutes: z.number().int().min(0).max(24 * 60).optional(),
  note: z.string().max(500).optional(),
});

/**
 * Review one overtime entry (overtime.approve, within the reviewer's scope and
 * plant access). Approving a day that was already worked pays at most the
 * overtime its punches show; a request approved before the day is worked is a
 * pre-approval (see below). Rate and category are recomputed as checkout
 * does, caps are applied, and a locked attendance month is refused.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "overtime.approve");
  const { id } = await ctx.params;
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");
  const { status, actualMinutes, note } = parsed.data;

  const log = await db.overtimeLog.findFirst({
    where: { id, companyId: session.companyId, employee: await scopedEmployeeWhere(session, scope) },
    include: { shiftType: true },
  });
  if (!log) return jsonError("Overtime entry not found", 404);
  if (!["PENDING", "AUTO_DRAFT"].includes(log.status)) return jsonError("This overtime entry can no longer be reviewed", 409);
  if (log.employeeId === session.employeeId) return jsonError("Your own request has to be reviewed by someone else", 403);

  const settings = await getCompanySettings(session.companyId);
  if (await isDateInLockedPayroll(session.companyId, log.date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  await assertAttendanceOpen(db, session.companyId, log.employeeId, log.date);
  // Same category and multiplier as checkout: plant holidays, rotation
  // week-offs and the night premium on top of the day rate.
  const shift = log.shiftType ?? await resolveShift(session.companyId, log.employeeId, log.date);
  const { otType, multiplier } = await overtimeRate(session.companyId, log.employeeId, log.date, shift, settings);

  // A request made in advance and approved before the shift is finished is a
  // pre-approval: it allows up to the approved minutes, but nothing has been
  // worked yet. Actual minutes stay 0 until checkout fills them in, so caps
  // and payroll never count time that was not (yet) worked.
  const worked = await db.attendanceRecord.findFirst({
    where: { companyId: session.companyId, employeeId: log.employeeId, date: log.date, checkOutAt: { not: null } },
    select: { otMinutes: true },
  });
  const preApproval = status === "APPROVED" && log.actualMinutes === 0 && log.plannedMinutes != null && !worked;
  // After the day is worked, approval pays at most the overtime its punches
  // show (the checkout figure), whatever was planned or typed in.
  const punchedLimit = worked ? worked.otMinutes : null;

  // Claim + cap check inside one Serializable transaction so two approvers
  // cannot both pass the weekly/monthly cap with stale aggregates.
  const result = await withTxRetry(() => db.$transaction(async (tx) => {
    const claim = await tx.overtimeLog.updateMany({
      where: { id, status: { in: ["PENDING", "AUTO_DRAFT"] } },
      data: { status: "APPROVED", approvedById: session.employeeId, approvedAt: new Date() },
    });
    if (claim.count === 0) return { conflict: true as const };

    let approvedMinutes = log.actualMinutes;
    if (status === "APPROVED") {
      const asked = preApproval ? (actualMinutes ?? log.plannedMinutes ?? 0) : actualMinutes ?? (log.actualMinutes || log.plannedMinutes || 0);
      if (punchedLimit !== null && punchedLimit <= 0) throw new Error("OT_NOT_WORKED");
      approvedMinutes = roundTo(punchedLimit === null ? asked : Math.min(asked, punchedLimit), settings.otRules.roundingMinutes);
      if (approvedMinutes < settings.otRules.minMinutesPerBlock) throw new Error("OT_MINIMUM");
      approvedMinutes = Math.min(approvedMinutes, await overtimeCapRemaining(tx, { companyId: session.companyId, employeeId: log.employeeId, date: log.date, settings, excludeLogId: log.id }));
      if (approvedMinutes <= 0) throw new Error("OT_CAP");
    }

    const updatedLog = await tx.overtimeLog.update({
      where: { id },
      data: {
        status, approvedById: session.employeeId, approvedAt: new Date(),
        actualMinutes: status === "APPROVED" && !preApproval ? approvedMinutes : log.actualMinutes,
        ...(preApproval ? { plannedMinutes: approvedMinutes } : {}),
        multiplier, otType, reason: note ?? log.reason,
      },
      include: { employee: { select: { firstName: true, lastName: true } } },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: `OVERTIME_${status}`,
      entity: "OvertimeLog", entityId: id, meta: { actualMinutes: updatedLog.actualMinutes, ...(preApproval ? { preApprovedMinutes: approvedMinutes } : {}) } }, tx);
    await notifyEmployee(tx, session.companyId, log.employeeId, {
      title: `Your overtime for ${log.date.toISOString().slice(0, 10)} was ${status === "APPROVED" ? (preApproval ? "pre-approved" : "approved") : "rejected"}`,
      body: note ?? null, link: "/overtime", type: "ATTENDANCE",
    });
    return { conflict: false as const, log: updatedLog };
  }, { isolationLevel: "Serializable" })).catch((error: unknown) => {
    if (error instanceof Error && error.message === "OT_NOT_WORKED") {
      throw new ApiError(409, "The punches of this day show no overtime, so there is nothing to approve");
    }
    if (error instanceof Error && error.message === "OT_MINIMUM") {
      throw new ApiError(400, "Approved overtime is below the minimum block");
    }
    if (error instanceof Error && error.message === "OT_CAP") {
      throw new ApiError(400, "The configured overtime cap has already been reached");
    }
    throw error;
  });

  if (result.conflict) return jsonError("This overtime entry can no longer be reviewed", 409);
  const updated = result.log;
  return Response.json({ log: updated });
});
