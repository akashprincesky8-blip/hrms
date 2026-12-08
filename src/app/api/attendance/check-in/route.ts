import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { checkPunchGeoFence, getCompanySettings, isHoliday, resolveShift } from "@/lib/attendance";
import { parseHHMM, computeLateArrival } from "@/lib/rules";
import { dateOnlyInTimeZone, monthStart } from "@/lib/utils";
import { notifyApprovers } from "@/lib/audit";

const bodySchema = z.object({
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const body = bodySchema.safeParse(await req.json().catch(() => ({})));
  if (!body.success) return jsonError("Invalid coordinates");
  const { lat, lng } = body.data;

  const settings = await getCompanySettings(session.companyId);
  const now = new Date();
  const dateOnly = dateOnlyInTimeZone(now, settings.timezone);

  const existing = await db.attendanceRecord.findUnique({
    where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
  });
  if (existing?.checkInAt) return jsonError("You have already checked in today");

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
    late = computeLateArrival(parseHHMM(shift.startTime), now, settings.lateRules, lateCount, settings.timezone);
  }
  const notes = [geo.note, late.isEscalation ? `Late-mark escalation: ${lateCount + 1} this month` : null]
    .filter(Boolean).join("; ") || null;

  const record = await db.attendanceRecord.upsert({
    where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
    create: {
      companyId: session.companyId, employeeId: session.employeeId, date: dateOnly,
      shiftTypeId: shift?.id, checkInAt: now, checkInGeoLat: lat, checkInGeoLng: lng,
      source: "PWA", status: holiday ? "HOLIDAY" : late.isLate ? "LATE" : "PRESENT",
      lateMinutes: late.lateMinutes, notes,
    },
    update: {
      checkInAt: now, checkInGeoLat: lat, checkInGeoLng: lng,
      status: holiday ? "HOLIDAY" : late.isLate ? "LATE" : "PRESENT",
      lateMinutes: late.lateMinutes, notes,
    },
    include: { shiftType: true },
  });

  if (late.isEscalation) {
    await notifyApprovers(session.companyId, {
      title: "Late-arrival escalation",
      body: `${session.name} has ${lateCount + 1} late marks this month.`,
      link: "/reports",
      type: "ATTENDANCE",
    });
  }
  return Response.json({ record, late });
});
