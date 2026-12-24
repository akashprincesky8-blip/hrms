/**
 * Helpers shared by the overtime and hour-extension routes. Not a route file:
 * Next.js only treats route.ts as an endpoint.
 */
import type { OvertimeStatus, Prisma, ShiftType } from "@prisma/client";
import { statutoryOtRemaining } from "@/lib/payroll/overtime";
import { isHoliday, isWeekOffFor, type ResolvedSettings } from "@/lib/attendance";
import { monthStart, weekStart } from "@/lib/utils";

export type OvertimeKind = "WEEKDAY" | "WEEK_OFF" | "HOLIDAY" | "NIGHT";

/**
 * Category and multiplier of a day's overtime, decided exactly as checkout
 * does (computeOvertime via computePunchPair): the employee's plant holidays
 * and rotation week-offs count, and the night premium is added on top of
 * whichever day rate applies. Approvals use this, so an approved figure never
 * pays a plant holiday or a rotation week-off at the weekday rate.
 */
export async function overtimeRate(
  companyId: string,
  employeeId: string,
  date: Date,
  shift: Pick<ShiftType, "workingDays" | "isNightShift"> | null,
  settings: Pick<ResolvedSettings, "otRules" | "weekOffDay">,
): Promise<{ otType: OvertimeKind; multiplier: number }> {
  const rules = settings.otRules;
  const holiday = await isHoliday(companyId, date, employeeId);
  const weekOff = !holiday && await isWeekOffFor(companyId, employeeId, date, settings.weekOffDay, shift);
  let otType: OvertimeKind = "WEEKDAY";
  let multiplier = rules.weekdayMultiplier;
  if (holiday) { otType = "HOLIDAY"; multiplier = rules.holidayMultiplier; }
  else if (weekOff) { otType = "WEEK_OFF"; multiplier = rules.weekOffMultiplier; }
  else if (shift?.isNightShift) otType = "NIGHT";
  if (shift?.isNightShift) multiplier += rules.nightShiftExtra;
  return { otType, multiplier };
}

/** Overtime that counts against the caps once a reviewer has decided it. */
const CAPPED: OvertimeStatus[] = ["APPROVED", "PAID"];

/**
 * Minutes a day may still be approved as paid overtime under the company's
 * daily, weekly and monthly caps. Usage is the employee's approved or paid
 * overtime earlier in the same week and month (the day itself excluded, as
 * its own figure is being decided). Call inside the deciding transaction.
 */
export async function overtimeCapRemaining(
  tx: Prisma.TransactionClient,
  input: { companyId: string; employeeId: string; date: Date; settings: Pick<ResolvedSettings, "otRules">; excludeLogId?: string },
): Promise<number> {
  const { companyId, employeeId, date } = input;
  // A published OT rule's day/week/quarter hour limits apply on top of the
  // company caps (the stricter wins), the same limits payroll enforces.
  const employee = await tx.employee.findFirst({ where: { id: employeeId, companyId }, select: { location: { select: { state: true } } } });
  const statutory = await statutoryOtRemaining(tx, { companyId, employeeId, date, state: employee?.location?.state ?? null, excludeLogId: input.excludeLogId });
  const rules = input.settings.otRules;
  const week = await tx.overtimeLog.aggregate({
    where: { companyId, employeeId, date: { gte: weekStart(date), lt: date }, status: { in: CAPPED } },
    _sum: { actualMinutes: true },
  });
  const month = await tx.overtimeLog.aggregate({
    where: { companyId, employeeId, date: { gte: monthStart(date.toISOString().slice(0, 7)), lt: date }, status: { in: CAPPED } },
    _sum: { actualMinutes: true },
  });
  return Math.max(0, Math.min(
    statutory.minutes ?? Number.POSITIVE_INFINITY,
    rules.dailyCapHours * 60,
    rules.weeklyCapHours * 60 - (week._sum.actualMinutes ?? 0),
    rules.monthlyCapHours * 60 - (month._sum.actualMinutes ?? 0),
  ));
}
