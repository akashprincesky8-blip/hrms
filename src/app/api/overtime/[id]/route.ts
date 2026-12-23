import { teamScope } from "@/lib/workforce";
import { z } from "zod";
import type { OvertimeStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isDateInLockedPayroll, isHoliday, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { isPayrollWorkingDay, roundTo } from "@/lib/rules";
import { monthStart, weekStart } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee } from "@/lib/notify";

type Ctx = { params: Promise<{ id: string }> };
const reviewSchema = z.object({
  status: z.enum(["APPROVED", "REJECTED"]),
  actualMinutes: z.number().int().min(0).max(24 * 60).optional(),
  note: z.string().max(500).optional(),
});

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const { id } = await ctx.params;
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");
  const { status, actualMinutes, note } = parsed.data;

  const log = await db.overtimeLog.findFirst({
    where: { id, companyId: session.companyId, employee:teamScope(session) },
    include: { shiftType: true },
  });
  if (!log) return jsonError("Overtime entry not found", 404);
  if (!["PENDING", "AUTO_DRAFT"].includes(log.status)) return jsonError("This overtime entry can no longer be reviewed", 409);
  if (log.employeeId === session.employeeId) return jsonError("Your own request has to be reviewed by someone else", 403);

  const settings = await getCompanySettings(session.companyId);
  const holiday = await isHoliday(session.companyId, log.date);
  const weekOff = !isPayrollWorkingDay(log.date, settings.weekOffDay, log.shiftType?.workingDays ?? 6, false);
  let multiplier = settings.otRules.weekdayMultiplier;
  let otType = log.otType;
  if (holiday) { multiplier = settings.otRules.holidayMultiplier; otType = "HOLIDAY"; }
  else if (weekOff) { multiplier = settings.otRules.weekOffMultiplier; otType = "WEEK_OFF"; }
  else if (log.shiftType?.isNightShift) {
    multiplier = settings.otRules.weekdayMultiplier + settings.otRules.nightShiftExtra;
    otType = "NIGHT";
  }

  if (await isDateInLockedPayroll(session.companyId, log.date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  // A request made in advance and approved before the shift is finished is a
  // pre-approval: it allows up to the approved minutes, but nothing has been
  // worked yet. Actual minutes stay 0 until checkout fills them in, so caps
  // and payroll never count time that was not (yet) worked.
  const preApproval = status === "APPROVED" && log.actualMinutes === 0 && log.plannedMinutes != null && !(await db.attendanceRecord.count({
    where: { companyId: session.companyId, employeeId: log.employeeId, date: log.date, checkOutAt: { not: null } },
  }));

  // Claim + cap check inside one Serializable transaction so two approvers
  // cannot both pass the weekly/monthly cap with stale aggregates.
  const result = await db.$transaction(async (tx) => {
    const claim = await tx.overtimeLog.updateMany({
      where: { id, status: { in: ["PENDING", "AUTO_DRAFT"] } },
      data: { status: "APPROVED", approvedById: session.employeeId, approvedAt: new Date() },
    });
    if (claim.count === 0) return { conflict: true as const };

    let approvedMinutes = log.actualMinutes;
    if (status === "APPROVED") {
      approvedMinutes = roundTo(preApproval ? (actualMinutes ?? log.plannedMinutes ?? 0) : actualMinutes ?? (log.actualMinutes || log.plannedMinutes || 0), settings.otRules.roundingMinutes);
      if (approvedMinutes < settings.otRules.minMinutesPerBlock) throw new Error("OT_MINIMUM");
      const payable: OvertimeStatus[] = ["APPROVED", "PAID"];
      const [weekUsed, monthUsed] = await Promise.all([
        tx.overtimeLog.aggregate({
          where: { companyId: session.companyId, employeeId: log.employeeId, id: { not: id }, date: { gte: weekStart(log.date), lte: log.date }, status: { in: payable } },
          _sum: { actualMinutes: true },
        }),
        tx.overtimeLog.aggregate({
          where: { companyId: session.companyId, employeeId: log.employeeId, id: { not: id }, date: { gte: monthStart(log.date.toISOString().slice(0, 7)), lte: log.date }, status: { in: payable } },
          _sum: { actualMinutes: true },
        }),
      ]);
      approvedMinutes = Math.min(
        approvedMinutes,
        settings.otRules.dailyCapHours * 60,
        Math.max(0, settings.otRules.weeklyCapHours * 60 - (weekUsed._sum.actualMinutes ?? 0)),
        Math.max(0, settings.otRules.monthlyCapHours * 60 - (monthUsed._sum.actualMinutes ?? 0)),
      );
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
  }, { isolationLevel: "Serializable" }).catch((error: unknown) => {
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
