import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isHoliday } from "@/lib/attendance";
import { isWeekOff, roundTo } from "@/lib/rules";
import { monthStart, weekStart } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";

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
    where: { id, companyId: session.companyId },
    include: { shiftType: true },
  });
  if (!log) return jsonError("Overtime entry not found", 404);
  if (!["PENDING", "AUTO_DRAFT"].includes(log.status)) return jsonError("This overtime entry can no longer be reviewed", 409);

  const settings = await getCompanySettings(session.companyId);
  const holiday = await isHoliday(session.companyId, log.date);
  const weekOff = isWeekOff(log.date, settings.weekOffDay);
  let multiplier = settings.otRules.weekdayMultiplier;
  let otType = log.otType;
  if (holiday) { multiplier = settings.otRules.holidayMultiplier; otType = "HOLIDAY"; }
  else if (weekOff) { multiplier = settings.otRules.weekOffMultiplier; otType = "WEEK_OFF"; }
  else if (log.shiftType?.isNightShift) {
    multiplier = settings.otRules.weekdayMultiplier + settings.otRules.nightShiftExtra;
    otType = "NIGHT";
  }

  let minutes = actualMinutes ?? (log.actualMinutes || log.plannedMinutes || 0);
  if (status === "APPROVED") {
    minutes = roundTo(minutes, settings.otRules.roundingMinutes);
    if (minutes < settings.otRules.minMinutesPerBlock) return jsonError("Approved overtime is below the minimum block");
    const payable = ["APPROVED", "PAID"] as never[];
    const [weekUsed, monthUsed] = await Promise.all([
      db.overtimeLog.aggregate({
        where: { companyId: session.companyId, employeeId: log.employeeId, id: { not: id }, date: { gte: weekStart(log.date), lte: log.date }, status: { in: payable } },
        _sum: { actualMinutes: true },
      }),
      db.overtimeLog.aggregate({
        where: { companyId: session.companyId, employeeId: log.employeeId, id: { not: id }, date: { gte: monthStart(log.date.toISOString().slice(0, 7)), lte: log.date }, status: { in: payable } },
        _sum: { actualMinutes: true },
      }),
    ]);
    minutes = Math.min(
      minutes,
      settings.otRules.dailyCapHours * 60,
      Math.max(0, settings.otRules.weeklyCapHours * 60 - (weekUsed._sum.actualMinutes ?? 0)),
      Math.max(0, settings.otRules.monthlyCapHours * 60 - (monthUsed._sum.actualMinutes ?? 0)),
    );
    if (minutes <= 0) return jsonError("The configured overtime cap has already been reached");
  }

  const updated = await db.overtimeLog.update({
    where: { id },
    data: {
      status, approvedById: session.employeeId, approvedAt: new Date(),
      actualMinutes: status === "APPROVED" ? minutes : log.actualMinutes,
      multiplier, otType, reason: note ?? log.reason,
    },
    include: { employee: { select: { firstName: true, lastName: true } } },
  });
  await writeAudit({
    companyId: session.companyId, userId: session.sub, action: `OVERTIME_${status}`,
    entity: "OvertimeLog", entityId: id, meta: { actualMinutes: updated.actualMinutes },
  });
  return Response.json({ log: updated });
});
