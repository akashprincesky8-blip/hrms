import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { checkPunchGeoFence, computePunchPair, getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { addCalendarDays, dateOnlyInTimeZone, monthStart } from "@/lib/utils";

const bodySchema = z.object({
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
}).refine((v) => (v.lat === undefined) === (v.lng === undefined), "lat and lng must be supplied together");

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const body = bodySchema.safeParse(await req.json().catch(() => ({})));
  if (!body.success) return jsonError("Invalid coordinates");
  const { lat, lng } = body.data;

  const settings = await getCompanySettings(session.companyId);
  const now = new Date();
  const today = dateOnlyInTimeZone(now, settings.timezone);
  const yesterday = addCalendarDays(today, -1);

  // Overnight workers check in on the preceding calendar day.
  const record = await db.attendanceRecord.findFirst({
    where: {
      companyId: session.companyId,
      employeeId: session.employeeId,
      date: { in: [today, yesterday] },
      checkInAt: { not: null },
      checkOutAt: null,
    },
    orderBy: { date: "desc" },
  });
  if (!record?.checkInAt) return jsonError("You have no open check-in for today or the previous night");
  if (now.getTime() - record.checkInAt.getTime() > 36 * 60 * 60 * 1000) {
    return jsonError("This check-in is too old to close; submit a regularization request");
  }
  if (await isDateInLockedPayroll(session.companyId, record.date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);

  const geo = await checkPunchGeoFence(session.companyId, session.employeeId, lat, lng, settings.enforceGeoFence);
  if (!geo.allowed) return jsonError(geo.error || "Punch is outside the permitted location", 403);

  const shift = record.shiftTypeId
    ? await db.shiftType.findFirst({ where: { id: record.shiftTypeId, companyId: session.companyId } })
    : await resolveShift(session.companyId, session.employeeId, record.date);
  const priorLateCount = await db.attendanceRecord.count({
    where: {
      employeeId: session.employeeId,
      companyId: session.companyId,
      status: "LATE",
      date: { gte: monthStart(record.date.toISOString().slice(0, 7)), lt: record.date },
    },
  });

  const computed = await computePunchPair({
    companyId: session.companyId, employeeId: session.employeeId, date: record.date,
    shift, checkInAt: record.checkInAt, checkOutAt: now, settings,
    existingLateCountThisMonth: priorLateCount,
  });
  const notes = [computed.notes, geo.note].filter(Boolean).join("; ") || null;

  const updated = await db.$transaction(async (tx) => {
    const claim = await tx.attendanceRecord.updateMany({
      where: { id: record.id, checkOutAt: null, checkInAt: record.checkInAt },
      data: { checkOutAt: now },
    });
    if (claim.count !== 1) throw new ApiError(409, "This check-in has already been closed or changed");
    if (computed.otMinutes > 0 && settings.otRules.autoDetectFromAttendance) {
      const approved = !settings.otRules.requirePreApproval;
      await tx.overtimeLog.upsert({
        where: { employeeId_date: { employeeId: session.employeeId!, date: record.date } },
        create: {
          companyId: session.companyId, employeeId: session.employeeId!, date: record.date,
          shiftTypeId: shift?.id, otType: computed.otType ?? "WEEKDAY",
          actualMinutes: computed.otMinutes, multiplier: computed.otMultiplier,
          status: approved ? "APPROVED" : "AUTO_DRAFT", approvedAt: approved ? now : null,
          reason: notes,
        },
        update: {
          actualMinutes: computed.otMinutes, otType: computed.otType ?? "WEEKDAY",
          multiplier: computed.otMultiplier, status: approved ? "APPROVED" : "AUTO_DRAFT",
          approvedAt: approved ? now : null, approvedById: null, payslipId: null, reason: notes,
        },
      });
    } else if (settings.otRules.autoDetectFromAttendance) {
      // No OT detected on this punch: clear any auto-detected/approved OT
      // from an earlier computation for the same day so payroll cannot pay
      // stale minutes. A PENDING pre-approval request is left for review.
      await tx.overtimeLog.deleteMany({
        where: {
          employeeId: session.employeeId!, date: record.date,
          status: { in: ["AUTO_DRAFT", "APPROVED"] },
        },
      });
    }
    const updated = await tx.attendanceRecord.update({
      where: { id: record.id },
      data: {
        checkOutAt: now, checkOutGeoLat: lat, checkOutGeoLng: lng,
        status: computed.status, lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes, workedMinutes: computed.workedMinutes,
        otMinutes: computed.otMinutes, notes,
      },
      include: { shiftType: true },
    });
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "ATTENDANCE_CHECK_OUT", entity: "AttendanceRecord", entityId: record.id, metaJson: { workedMinutes: computed.workedMinutes, otMinutes: computed.otMinutes } } });
    return updated;
  });

  return Response.json({ record: updated, computed: { ...computed, notes } });
});
