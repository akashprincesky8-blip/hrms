import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings } from "@/lib/attendance";
import { isHoliday } from "@/lib/attendance";

type Ctx = { params: Promise<{ id: string }> };

const reviewSchema = z.object({
  status: z.enum(["APPROVED", "REJECTED"]),
  actualMinutes: z.number().int().min(0).optional(),
  note: z.string().optional(),
});

/** PATCH: approve / reject an overtime request (approver only). */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const { id } = await ctx.params;
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");

  const { status, actualMinutes, note } = parsed.data;
  const log = await db.overtimeLog.findUnique({ where: { id }, include: { shiftType: true } });
  if (!log) return jsonError("Overtime entry not found", 404);

  const settings = await getCompanySettings(session.companyId);

  // Determine multiplier by OT type (same logic as the engine)
  const holiday = await isHoliday(log.companyId, log.date);
  const weekOff = log.date.getDay() === settings.weekOffDay;
  let multiplier = settings.otRules.weekdayMultiplier;
  let otType = log.otType;
  if (holiday) {
    multiplier = settings.otRules.holidayMultiplier;
    otType = "HOLIDAY";
  } else if (weekOff) {
    multiplier = settings.otRules.weekOffMultiplier;
    otType = "WEEK_OFF";
  } else if (log.shiftType?.isNightShift) {
    multiplier = settings.otRules.weekdayMultiplier + settings.otRules.nightShiftExtra;
    otType = "NIGHT";
  }

  const updated = await db.overtimeLog.update({
    where: { id },
    data: {
      status,
      approvedById: session.employeeId,
      approvedAt: new Date(),
      actualMinutes: actualMinutes ?? log.actualMinutes ?? log.plannedMinutes ?? 0,
      multiplier,
      otType,
      reason: note ?? log.reason,
    },
    include: { employee: { select: { firstName: true, lastName: true } } },
  });

  return Response.json({ log: updated });
});
