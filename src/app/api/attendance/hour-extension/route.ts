import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { dateOnlySchema } from "@/lib/validation";
import { getCompanySettings, isDateInLockedPayroll, isHoliday, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { isPayrollWorkingDay } from "@/lib/rules";
import { dateOnlyInTimeZone, minutesBetween, monthStart, parseDateOnly, zonedDateTimeToUtc } from "@/lib/utils";
import { teamScope } from "@/lib/workforce";

/**
 * "I stayed late after closing time" requests.
 *
 * An employee who works beyond the end of their shift asks HR for the extra
 * time. This is the same data as an overtime log, but with an explicit request
 * trail (requested vs approved minutes), a reason, and an independent review
 * that can also grant compensatory off minutes instead of pay.
 */
const requestSchema = z.object({
  action: z.literal("request"),
  date: dateOnlySchema,
  reason: z.string().trim().min(5).max(300),
});
const reviewSchema = z.object({
  action: z.literal("review"),
  id: z.string().min(1),
  approve: z.boolean(),
  approvedMinutes: z.number().int().min(0).max(24 * 60).optional(),
  compOffMinutes: z.number().int().min(0).max(24 * 60).optional(),
  note: z.string().trim().max(300).optional(),
});

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const settings = await getCompanySettings(session.companyId);
  const month = new URL(req.url).searchParams.get("month") ?? dateOnlyInTimeZone(new Date(), settings.timezone).toISOString().slice(0, 7);
  const start = monthStart(month);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const employeeScope = isApprover
    ? { companyId: session.companyId, employee: teamScope(session) }
    : { companyId: session.companyId, employeeId: session.employeeId ?? "" };
  const rows = await db.hourExtensionRequest.findMany({
    where: { ...employeeScope, date: { gte: start, lt: end } },
    include: {
      employee: { select: { employeeCode: true, firstName: true, lastName: true, id: true } },
      attendance: { select: { checkInAt: true, checkOutAt: true, workedMinutes: true, status: true } },
    },
    orderBy: { date: "desc" },
    take: 300,
  });
  const policy = await db.companySettings.findUnique({ where: { companyId: session.companyId }, select: { otRuleJson: true } });
  const otPolicy = (policy?.otRuleJson ?? {}) as { compOffEnabled?: boolean; compOffRate?: number; compOffExpiryDays?: number };
  return Response.json({
    rows: rows.map((r) => ({ ...r, own: r.employeeId === session.employeeId, canReview: isApprover && r.employeeId !== session.employeeId && r.status === "PENDING" })),
    isApprover,
    policy: {
      compOffEnabled: otPolicy.compOffEnabled !== false,
      compOffRate: typeof otPolicy.compOffRate === "number" ? otPolicy.compOffRate : 1,
      compOffExpiryDays: typeof otPolicy.compOffExpiryDays === "number" ? otPolicy.compOffExpiryDays : 90,
    },
    month,
  });
});

/**
 * Eligibility for today: the kiosk/attendance screen uses this to decide
 * whether to offer the "request extra time" action right after a checkout.
 */
export const PATCH = handle(async () => {
  const session = await requireAuth();
  if (!session.employeeId) return Response.json({ eligible: false, reason: "No employee profile linked to this account" });
  const settings = await getCompanySettings(session.companyId);
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const record = await db.attendanceRecord.findFirst({
    where: { companyId: session.companyId, employeeId: session.employeeId, date: today },
    include: { shiftType: true },
  });
  if (!record?.checkInAt || !record.checkOutAt) return Response.json({ eligible: false, reason: "Not checked out yet", date: today.toISOString().slice(0, 10) });
  const shift = record.shiftType ?? (await resolveShift(session.companyId, session.employeeId, record.date));
  if (!shift) return Response.json({ eligible: false, reason: "No shift configured" });
  const sessionEnd = shiftEnd(record.date, shift.startTime, shift.endTime, settings.timezone);
  const extra = minutesBetween(sessionEnd, record.checkOutAt);
  const existing = await db.hourExtensionRequest.findUnique({ where: { employeeId_date: { employeeId: session.employeeId, date: today } } });
  const cap = settings.otRules.dailyCapHours * 60;
  return Response.json({
    eligible: extra >= settings.otRules.minimumMinutes && !existing && settings.otRules.enabled,
    date: today.toISOString().slice(0, 10),
    extraMinutes: extra,
    requestableMinutes: Math.min(Math.max(0, extra), cap),
    minimumMinutes: settings.otRules.minimumMinutes,
    dailyCapMinutes: cap,
    existing: existing ? { id: existing.id, status: existing.status, requestedMinutes: existing.requestedMinutes, approvedMinutes: existing.approvedMinutes } : null,
    reason: !settings.otRules.enabled
      ? "Extra-hour requests are disabled for this company"
      : existing
        ? "A request for today already exists"
        : extra < settings.otRules.minimumMinutes
          ? `No extra time beyond the shift closing was recorded`
          : null,
    sessionEnd: sessionEnd.toISOString(),
    checkedOutAt: record.checkOutAt.toISOString(),
  }, { headers: { "Cache-Control": "private, no-store" } });
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = z.union([requestSchema, reviewSchema]).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Check the date, reason and extra minutes");
  const d = parsed.data;
  const settings = await getCompanySettings(session.companyId);

  if (d.action === "request") {
    const date = parseDateOnly(d.date);
    if (!date) return jsonError("Invalid date");
    if (date > dateOnlyInTimeZone(new Date(), settings.timezone)) return jsonError("You can only request extra hours after they were worked");
    if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
    const record = await db.attendanceRecord.findFirst({
      where: { companyId: session.companyId, employeeId: session.employeeId, date },
      include: { shiftType: true },
    });
    if (!record?.checkInAt || !record.checkOutAt) return jsonError("Finish (check out) the shift before requesting extra hours", 409);
    if (!settings.otRules.enabled) return jsonError("Extra-hour requests are disabled for this company", 409);
    const shift = record.shiftType ?? await resolveShift(session.companyId, session.employeeId, date);
    if (!shift) return jsonError("No shift is configured for this date", 409);
    const sessionEnd = shiftEnd(record.date, shift.startTime, shift.endTime, settings.timezone);
    // Signed difference: a checkout before shift end is nothing to approve.
    const extra = minutesBetween(sessionEnd, record.checkOutAt);
    if (record.workedMinutes <= 0 || extra <= 0) return jsonError("No extra time beyond the shift closing was recorded", 409);
    // Below the minimum the request is pointless, but the employee is told the
    // exact minutes so they know why (and can add a note to HR instead).
    if (extra < settings.otRules.minimumMinutes) {
      return jsonError(`Only ${extra} extra minute(s) recorded; the minimum extra-time request is ${settings.otRules.minimumMinutes} minutes`, 409);
    }
    const existing = await db.hourExtensionRequest.findUnique({ where: { employeeId_date: { employeeId: session.employeeId, date } } });
    if (existing) return jsonError("A request for this date already exists", 409);
    const holiday = await isHoliday(session.companyId, date);
    const weekOff = !isPayrollWorkingDay(date, settings.weekOffDay, shift.workingDays ?? 6, holiday);
    const category = holiday ? "HOLIDAY" : weekOff ? "WEEK_OFF" : shift.isNightShift ? "NIGHT" : "WEEKDAY";
    const created = await db.$transaction(async (tx) => {
      const row = await tx.hourExtensionRequest.create({
        data: {
          companyId: session.companyId,
          employeeId: session.employeeId!,
          attendanceId: record.id,
          date,
          sessionEnd,
          requestedAt: record.checkOutAt!,
          requestedMinutes: Math.min(extra, settings.otRules.dailyCapHours * 60),
          reason: d.reason,
          category,
        },
      });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOUR_EXTENSION_REQUESTED", entity: "HourExtensionRequest", entityId: row.id, meta: { date: d.date, requestedMinutes: row.requestedMinutes, category } }, tx);
      return row;
    });
    return Response.json({ request: created });
  }

  // Independent review by HR/Admin/Manager (never the requester).
  await requireAuth(["ADMIN", "HR", "MANAGER"]);
  // Managers review only their own team, as for leave and overtime.
  const row = await db.hourExtensionRequest.findFirst({ where: { id: d.id, companyId: session.companyId, employee: teamScope(session) }, include: { attendance: true } });
  if (!row) return jsonError("Request not found", 404);
  if (row.status !== "PENDING") return jsonError("This request was already reviewed", 409);
  if (row.employeeId === session.employeeId) return jsonError("Your own request has to be reviewed by someone else", 403);
  if (await isDateInLockedPayroll(session.companyId, row.date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);

  const shift = await resolveShift(session.companyId, row.employeeId, row.date);
  const holiday = await isHoliday(session.companyId, row.date);
  const weekOff = !isPayrollWorkingDay(row.date, settings.weekOffDay, shift?.workingDays ?? 6, holiday);
  let multiplier = settings.otRules.weekdayMultiplier;
  let category = row.category;
  if (holiday) { multiplier = settings.otRules.holidayMultiplier; category = "HOLIDAY"; }
  else if (weekOff) { multiplier = settings.otRules.weekOffMultiplier; category = "WEEK_OFF"; }
  else if (shift?.isNightShift) category = "NIGHT";
  // Night premium on top of whichever day rate applies (as in computeOvertime).
  if (shift?.isNightShift) multiplier += settings.otRules.nightShiftExtra;

  const requested = Math.max(0, Math.min(d.approvedMinutes ?? row.requestedMinutes, row.requestedMinutes));
  const compOff = d.approve ? Math.min(d.compOffMinutes ?? 0, requested) : 0;
  await db.$transaction(async (tx) => {
    const claim = await tx.hourExtensionRequest.updateMany({
      where: { id: row.id, status: "PENDING" },
      data: {
        status: d.approve ? "APPROVED" : "REJECTED",
        approvedMinutes: d.approve ? requested : 0,
        compOffMinutes: compOff,
        reviewerId: session.sub,
        reviewedAt: new Date(),
        reviewNote: d.note,
      },
    });
    if (!claim.count) throw new ApiError(409, "Request changed; reload");
    if (!d.approve) {
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOUR_EXTENSION_REJECTED", entity: "HourExtensionRequest", entityId: row.id }, tx);
      return;
    }
    // The payable part feeds the normal overtime ledger so payroll, caps and
    // Tally all keep a single source of truth. Comp-off is recorded separately.
    const payable = requested - compOff;
    if (payable > 0) {
      await tx.overtimeLog.upsert({
        where: { employeeId_date: { employeeId: row.employeeId, date: row.date } },
        create: {
          companyId: session.companyId,
          employeeId: row.employeeId,
          date: row.date,
          shiftTypeId: shift?.id,
          otType: category,
          actualMinutes: payable,
          multiplier,
          status: "APPROVED",
          approvedById: session.employeeId ?? null,
          approvedAt: new Date(),
          reason: d.note ?? row.reason,
        },
        update: {
          actualMinutes: payable,
          otType: category,
          multiplier,
          status: "APPROVED",
          approvedById: session.employeeId ?? null,
          approvedAt: new Date(),
          payslipId: null,
          reason: d.note ?? row.reason,
        },
      });
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOUR_EXTENSION_APPROVED", entity: "HourExtensionRequest", entityId: row.id, meta: { approvedMinutes: requested, compOffMinutes: compOff, category } }, tx);
  });
  return Response.json({ ok: true, approvedMinutes: d.approve ? requested : 0, compOffMinutes: compOff });
});

/**
 * Shift end instant for a shift start date (handles overnight shifts), in the
 * company's timezone: an 18:00 closing in Asia/Kolkata is 12:30 UTC.
 */
function shiftEnd(date: Date, start: string, end: string, timeZone: string) {
  const [sh, sm] = start.split(":").map(Number);
  const [eh, em] = end.split(":").map(Number);
  const overnight = eh * 60 + em <= sh * 60 + sm;
  const day = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + (overnight ? 1 : 0)));
  const instant = zonedDateTimeToUtc(day.toISOString().slice(0, 10), end, timeZone);
  if (!instant) throw new ApiError(409, "The shift closing time is not valid");
  return instant;
}
