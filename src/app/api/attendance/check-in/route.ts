import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { checkPunchGeoFence, getCompanySettings, isDateInLockedPayroll, isHoliday, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { parseHHMM, computeLateArrival, graceMinutesForShift, shiftWindow } from "@/lib/rules";
import { dateOnlyInTimeZone, monthStart } from "@/lib/utils";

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
  const dateOnly = dateOnlyInTimeZone(now, settings.timezone);
  if (await isDateInLockedPayroll(session.companyId, dateOnly)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);

  const existing = await db.attendanceRecord.findUnique({
    where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
  });
  if (existing?.checkInAt) return jsonError("You have already checked in today");
  // Approved leave materializes ON_LEAVE records; overwriting one with a
  // punch would leave the leave APPROVED (and its balance consumed) while
  // the day is also counted as worked. Make HR cancel the leave first.
  if (existing?.status === "ON_LEAVE") {
    return jsonError("You have approved leave today. Ask HR to cancel the leave before checking in.", 409);
  }

  const geo = await checkPunchGeoFence(session.companyId, session.employeeId, lat, lng, settings.enforceGeoFence);
  if (!geo.allowed) return jsonError(geo.error || "Punch is outside the permitted location", 403);

  const shift = await resolveShift(session.companyId, session.employeeId, dateOnly);
  const holiday = await isHoliday(session.companyId, dateOnly);
  const lateCount = await db.attendanceRecord.count({
    where: {
      employeeId: session.employeeId,
      companyId: session.companyId,
      status: "LATE",
      date: { gte: monthStart(dateOnly.toISOString().slice(0, 7)), lt: dateOnly },
    },
  });

  let late = { lateMinutes: 0, isLate: false, isEscalation: false, effectiveLateMinutes: 0 };
  if (shift && !holiday) {
    const win = shiftWindow(shift.startTime, shift.endTime, shift.breakMinutes);
    const lateRulesForShift = {
      ...settings.lateRules,
      graceMinutes: graceMinutesForShift(shift.graceMinutes, settings.lateRules.graceMinutes),
    };
    late = computeLateArrival(parseHHMM(shift.startTime), now, lateRulesForShift, lateCount, settings.timezone, win.end);
  }
  const notes = [geo.note, late.isEscalation ? `Late-mark escalation: ${lateCount + 1} this month` : null]
    .filter(Boolean).join("; ") || null;

  const record = await db.$transaction(async (tx) => {
    await tx.attendanceRecord.createMany({
      data: [{ companyId: session.companyId, employeeId: session.employeeId!, date: dateOnly, shiftTypeId: shift?.id }],
      skipDuplicates: true,
    });
    const claimed = await tx.attendanceRecord.updateMany({
      where: { employeeId: session.employeeId!, date: dateOnly, checkInAt: null, status: { not: "ON_LEAVE" } },
      data: { checkInAt: now, checkInGeoLat: lat, checkInGeoLng: lng, shiftTypeId: shift?.id,
        source: "PWA", status: holiday ? "HOLIDAY" : late.isLate ? "LATE" : "PRESENT", lateMinutes: late.lateMinutes, notes },
    });
    if (claimed.count !== 1) throw new ApiError(409, "Already checked in or approved leave exists for today");
    const record = await tx.attendanceRecord.findUniqueOrThrow({ where: { employeeId_date: { employeeId: session.employeeId!, date: dateOnly } }, include: { shiftType: true } });
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "ATTENDANCE_CHECK_IN", entity: "AttendanceRecord", entityId: record.id, metaJson: { date: dateOnly.toISOString().slice(0, 10), lateMinutes: late.lateMinutes } } });
    if (late.isEscalation) {
      const users = await tx.user.findMany({ where: { companyId: session.companyId, isActive: true, role: { in: ["ADMIN", "HR", "MANAGER"] } }, select: { id: true } });
      if (users.length) await tx.notification.createMany({ data: users.map((user) => ({ userId: user.id, title: "Late-arrival escalation", body: `${session.name} has ${lateCount + 1} late marks this month.`, link: "/reports", type: "ATTENDANCE" })) });
    }
    return record;
  });

  return Response.json({ record, late });
});
