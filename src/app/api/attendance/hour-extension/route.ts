import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { dateOnlySchema } from "@/lib/validation";
import type { Prisma } from "@prisma/client";
import { getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { assertAttendanceOpen } from "@/lib/attendance-lock";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { addCalendarDays, dateOnlyInTimeZone, minutesBetween, monthStart, parseDateOnly, zonedDateTimeToUtc } from "@/lib/utils";
import { ensureLeaveBalance, recomputeCarryForward } from "@/lib/leave";
import { withTxRetry } from "@/lib/tx-retry";
import { overtimeCapRemaining, overtimeRate } from "@/app/api/overtime/_lib";

/**
 * "I stayed late after closing time" requests.
 *
 * An employee who works beyond the end of their shift asks HR for the extra
 * time. This is the same data as an overtime log, but with an explicit request
 * trail (requested vs approved minutes), a reason, and an independent review
 * that can also grant compensatory off minutes instead of pay.
 *
 * Reviewers hold attendance.extensions.approve and see only the people their
 * scope covers within their plant access. The paid part is priced like
 * checkout overtime (plant holidays, rotation week-offs, night premium) and
 * limited by the daily, weekly and monthly overtime caps. Requests and
 * reviews are refused once the attendance month is locked. The decision is
 * final for the day: later punch recomputation (syncOvertime in
 * src/lib/punch-log.ts) never pays the comp-off minutes again.
 */
/** Leave type code that receives compensatory-off credit. */
const COMP_OFF_CODE = "CO";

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
  const scope = session.role === "CONTRACTOR" ? "NONE" : await permissionScope(session, "attendance.extensions.approve");
  const isApprover = scope !== "NONE" && scope !== "OWN";
  const employeeScope: Prisma.HourExtensionRequestWhereInput = isApprover
    ? { companyId: session.companyId, employee: await scopedEmployeeWhere(session, scope) }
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
  const policy = await compOffTerms(session.companyId);
  const compOffLeaveType = isApprover ? !!(await db.leaveType.count({ where: { companyId: session.companyId, code: COMP_OFF_CODE } })) : false;
  return Response.json({
    rows: rows.map((r) => ({ ...r, own: r.employeeId === session.employeeId, canReview: isApprover && r.employeeId !== session.employeeId && r.status === "PENDING" })),
    isApprover,
    policy: { ...policy, compOffLeaveType, dayMinutes: settings.payrollRules.hoursPerDay * 60 },
    month,
  });
});

/**
 * Eligibility after a checkout: the kiosk/attendance screen uses this to
 * decide whether to offer the "request extra time" action. It looks at the
 * record that was just closed, which for a night shift is the previous day's.
 */
export const PATCH = handle(async () => {
  // The shared terminal asks right after a code + PIN punch, so a punch-only
  // session is accepted (and preferred over a password session in the same
  // browser, so the request is always for the person at the terminal).
  const session = await requireAuth(undefined, { allowCodeSession: true });
  if (!session.employeeId) return Response.json({ eligible: false, reason: "No employee profile linked to this account" });
  const settings = await getCompanySettings(session.companyId);
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const days = [today, addCalendarDays(today, -1)];
  const open = await db.attendanceRecord.findFirst({
    where: { companyId: session.companyId, employeeId: session.employeeId, date: { in: days }, checkInAt: { not: null, gte: new Date(Date.now() - 36 * 3600_000) }, checkOutAt: null },
    orderBy: { date: "desc" },
  });
  const record = open ? null : await db.attendanceRecord.findFirst({
    where: { companyId: session.companyId, employeeId: session.employeeId, date: { in: days }, checkInAt: { not: null }, checkOutAt: { not: null } },
    orderBy: [{ checkOutAt: "desc" }],
    include: { shiftType: true },
  });
  if (!record?.checkInAt || !record.checkOutAt) return Response.json({ eligible: false, reason: "Not checked out yet", date: (open?.date ?? today).toISOString().slice(0, 10) });
  const date = record.date;
  const shift = record.shiftType ?? (await resolveShift(session.companyId, session.employeeId, date));
  if (!shift) return Response.json({ eligible: false, reason: "No shift configured", date: date.toISOString().slice(0, 10) });
  const sessionEnd = shiftEnd(date, shift.startTime, shift.endTime, settings.timezone);
  const extra = minutesBetween(sessionEnd, record.checkOutAt);
  const existing = await db.hourExtensionRequest.findUnique({ where: { employeeId_date: { employeeId: session.employeeId, date } } });
  const cap = settings.otRules.dailyCapHours * 60;
  return Response.json({
    eligible: extra >= settings.otRules.minimumMinutes && !existing && settings.otRules.enabled,
    date: date.toISOString().slice(0, 10),
    extraMinutes: extra,
    requestableMinutes: Math.min(Math.max(0, extra), cap),
    minimumMinutes: settings.otRules.minimumMinutes,
    dailyCapMinutes: cap,
    existing: existing ? { id: existing.id, status: existing.status, requestedMinutes: existing.requestedMinutes, approvedMinutes: existing.approvedMinutes } : null,
    reason: !settings.otRules.enabled
      ? "Extra-hour requests are disabled for this company"
      : existing
        ? "A request for this shift already exists"
        : extra < settings.otRules.minimumMinutes
          ? `No extra time beyond the shift closing was recorded`
          : null,
    sessionEnd: sessionEnd.toISOString(),
    checkedOutAt: record.checkOutAt.toISOString(),
  }, { headers: { "Cache-Control": "private, no-store" } });
});

export const POST = handle(async (req: Request) => {
  const body: unknown = await req.json().catch(() => null);
  // Requests come from the employee, including the shared terminal's punch-only
  // session. Reviews stay behind a password session of an approver.
  const reviewing = (body as { action?: unknown } | null)?.action === "review";
  const session = reviewing ? await requireAuth() : await requireAuth(undefined, { allowCodeSession: true });
  const reviewScope = reviewing ? await requirePermission(session, "attendance.extensions.approve") : null;
  if (!reviewing && !session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = z.union([requestSchema, reviewSchema]).safeParse(body);
  if (!parsed.success) return jsonError("Check the date, reason and extra minutes");
  const d = parsed.data;
  const settings = await getCompanySettings(session.companyId);

  if (d.action === "request") {
    const employeeId = session.employeeId!;
    const date = parseDateOnly(d.date);
    if (!date) return jsonError("Invalid date");
    if (date > dateOnlyInTimeZone(new Date(), settings.timezone)) return jsonError("You can only request extra hours after they were worked");
    if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
    await assertAttendanceOpen(db, session.companyId, employeeId, date);
    const record = await db.attendanceRecord.findFirst({
      where: { companyId: session.companyId, employeeId, date },
      include: { shiftType: true },
    });
    if (!record?.checkInAt || !record.checkOutAt) return jsonError("Finish (check out) the shift before requesting extra hours", 409);
    if (!settings.otRules.enabled) return jsonError("Extra-hour requests are disabled for this company", 409);
    const shift = record.shiftType ?? await resolveShift(session.companyId, employeeId, date);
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
    const existing = await db.hourExtensionRequest.findUnique({ where: { employeeId_date: { employeeId, date } } });
    if (existing) return jsonError("A request for this date already exists", 409);
    const { otType: category } = await overtimeRate(session.companyId, employeeId, date, shift, settings);
    const created = await db.$transaction(async (tx) => {
      const row = await tx.hourExtensionRequest.create({
        data: {
          companyId: session.companyId,
          employeeId,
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
  // Managers review only their own team, as for leave and overtime.
  const row = await db.hourExtensionRequest.findFirst({ where: { id: d.id, companyId: session.companyId, employee: await scopedEmployeeWhere(session, reviewScope!) }, include: { attendance: true } });
  if (!row) return jsonError("Request not found", 404);
  if (row.status !== "PENDING") return jsonError("This request was already reviewed", 409);
  if (row.employeeId === session.employeeId) return jsonError("Your own request has to be reviewed by someone else", 403);
  if (await isDateInLockedPayroll(session.companyId, row.date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  await assertAttendanceOpen(db, session.companyId, row.employeeId, row.date);

  // Priced exactly like checkout overtime (computeOvertime): the employee's
  // plant holidays and rotation week-offs, night premium on top of the day rate.
  const shift = row.attendance?.shiftTypeId
    ? await db.shiftType.findFirst({ where: { id: row.attendance.shiftTypeId, companyId: session.companyId } }) ?? await resolveShift(session.companyId, row.employeeId, row.date)
    : await resolveShift(session.companyId, row.employeeId, row.date);
  const { otType: category, multiplier } = await overtimeRate(session.companyId, row.employeeId, row.date, shift, settings);

  const requested = Math.max(0, Math.min(d.approvedMinutes ?? row.requestedMinutes, row.requestedMinutes));
  const compOff = d.approve ? Math.min(d.compOffMinutes ?? 0, requested) : 0;
  // Comp-off is a leave credit, not a note: it is added to the employee's
  // "CO" leave balance in days (company hours per day, tenths of a day as
  // leave balances are stored), so it can actually be applied for and taken.
  const compOffPolicy = await compOffTerms(session.companyId);
  let compOffDays = 0;
  let compOffType: { id: string; annualQuota: unknown; accrualPerMonth: unknown; isCarryForward: boolean; maxCarryForward: unknown; accrualMode: string } | null = null;
  if (compOff > 0) {
    if (!compOffPolicy.compOffEnabled) return jsonError("Compensatory off is disabled for this company; approve the time as paid overtime instead", 409);
    compOffType = await db.leaveType.findFirst({ where: { companyId: session.companyId, code: COMP_OFF_CODE } });
    if (!compOffType) return jsonError(`Comp-off cannot be credited: add a leave type with code "${COMP_OFF_CODE}" (Comp Off) in Settings → Leave types, or approve the time as paid overtime`, 409);
    compOffDays = compOffMinutesToDays(compOff, compOffPolicy.compOffRate, settings.payrollRules.hoursPerDay);
    if (compOffDays <= 0) {
      const tenth = Math.ceil((settings.payrollRules.hoursPerDay * 60) / 10 / 2 / compOffPolicy.compOffRate);
      return jsonError(`${compOff} minute(s) is too little to credit as comp-off (balances are kept in tenths of a day); give at least ${tenth} minutes or pay it as overtime`, 400);
    }
  }
  // Claim, cap check and ledger write in one Serializable transaction (retried
  // on a serialization failure), so two reviewers cannot both pass the caps.
  const decided = await withTxRetry(() => db.$transaction(async (tx) => {
    // The paid part counts against the overtime caps like any approved
    // overtime; comp-off minutes do not. Over the cap the paid part is cut.
    const wanted = d.approve ? requested - compOff : 0;
    const payable = wanted > 0 ? Math.min(wanted, await overtimeCapRemaining(tx, { companyId: session.companyId, employeeId: row.employeeId, date: row.date, settings })) : 0;
    if (wanted > 0 && payable <= 0) throw new ApiError(409, "The configured overtime cap has already been reached; give the extra time as comp-off or reject it");
    const approvedTotal = d.approve ? compOff + payable : 0;
    const claim = await tx.hourExtensionRequest.updateMany({
      where: { id: row.id, status: "PENDING" },
      data: {
        status: d.approve ? "APPROVED" : "REJECTED",
        approvedMinutes: approvedTotal,
        compOffMinutes: compOff,
        reviewerId: session.sub,
        reviewedAt: new Date(),
        reviewNote: d.note,
      },
    });
    if (!claim.count) throw new ApiError(409, "Request changed; reload");
    const day = { employeeId_date: { employeeId: row.employeeId, date: row.date } };
    const existingOt = await tx.overtimeLog.findUnique({ where: day });
    if (existingOt?.status === "PAID") throw new ApiError(409, "Overtime for this day was already paid in payroll and cannot be changed");
    if (!d.approve) {
      // The checkout may already have auto-detected (and, without
      // pre-approval, auto-approved) overtime for the same extra minutes.
      // Rejecting the request takes those minutes back out, so payroll never
      // pays time HR refused. Overtime someone approved by hand stays.
      if (existingOt && !existingOt.approvedById && ["AUTO_DRAFT", "APPROVED"].includes(existingOt.status)) {
        const remaining = Math.max(0, existingOt.actualMinutes - row.requestedMinutes);
        if (remaining > 0) await tx.overtimeLog.update({ where: { id: existingOt.id }, data: { actualMinutes: remaining } });
        else await tx.overtimeLog.delete({ where: { id: existingOt.id } });
      }
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOUR_EXTENSION_REJECTED", entity: "HourExtensionRequest", entityId: row.id, meta: { overtimeMinutesBefore: existingOt?.actualMinutes ?? 0 } }, tx);
      return { approvedMinutes: 0, payableMinutes: 0 };
    }
    // The payable part feeds the normal overtime ledger so payroll, caps and
    // Tally all keep a single source of truth: the day's overtime becomes
    // exactly the payable minutes (any auto-detected figure is replaced, and
    // removed when everything was given as comp-off).
    if (payable > 0) {
      const log = await tx.overtimeLog.upsert({
        where: day,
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
      await tx.hourExtensionRequest.update({ where: { id: row.id }, data: { overtimeLogId: log.id } });
    } else if (existingOt) {
      await tx.overtimeLog.delete({ where: { id: existingOt.id } });
    }
    if (compOffDays > 0 && compOffType) {
      const year = row.date.getUTCFullYear();
      const balance = await ensureLeaveBalance(tx, row.employeeId, compOffType, year);
      await tx.leaveBalance.update({ where: { id: balance.id }, data: { entitled: { increment: compOffDays } } });
      // Each credit is tracked so it can lapse compOffExpiryDays after it
      // was earned (comp-off-expiry job); 0 or less = never expires.
      await tx.compOffCredit.create({
        data: {
          companyId: session.companyId, employeeId: row.employeeId, leaveTypeId: compOffType.id, sourceId: row.id,
          earnedOn: row.date, expiresOn: compOffPolicy.compOffExpiryDays > 0 ? addCalendarDays(row.date, compOffPolicy.compOffExpiryDays) : null,
          days: compOffDays,
        },
      });
      // A credit to last year's balance carries into the years after it.
      await recomputeCarryForward(tx, row.employeeId, compOffType.id, year);
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOUR_EXTENSION_APPROVED", entity: "HourExtensionRequest", entityId: row.id, meta: { approvedMinutes: approvedTotal, requestedPayableMinutes: wanted, compOffMinutes: compOff, compOffDays, payableMinutes: payable, category, multiplier } }, tx);
    return { approvedMinutes: approvedTotal, payableMinutes: payable };
  }, { isolationLevel: "Serializable" }));
  return Response.json({ ok: true, approvedMinutes: decided.approvedMinutes, payableMinutes: decided.payableMinutes, cappedMinutes: d.approve ? requested - compOff - decided.payableMinutes : 0, compOffMinutes: compOff, compOffDays });
});

async function compOffTerms(companyId: string) {
  const policy = await db.companySettings.findUnique({ where: { companyId }, select: { otRuleJson: true } });
  const otPolicy = (policy?.otRuleJson ?? {}) as { compOffEnabled?: boolean; compOffRate?: number; compOffExpiryDays?: number };
  return {
    compOffEnabled: otPolicy.compOffEnabled !== false,
    compOffRate: typeof otPolicy.compOffRate === "number" && otPolicy.compOffRate > 0 ? otPolicy.compOffRate : 1,
    compOffExpiryDays: typeof otPolicy.compOffExpiryDays === "number" ? otPolicy.compOffExpiryDays : 90,
  };
}

/** Comp-off minutes (times the comp-off rate) as leave days, to the nearest tenth of a day. */
function compOffMinutesToDays(minutes: number, rate: number, hoursPerDay: number) {
  const dayMinutes = Math.max(1, hoursPerDay) * 60;
  return Math.round(((minutes * rate) / dayMinutes) * 10) / 10;
}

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
