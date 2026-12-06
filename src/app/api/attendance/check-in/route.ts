import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isHoliday, distanceMeters, resolveShift } from "@/lib/attendance";
import { parseHHMM, computeLateArrival } from "@/lib/rules";

const bodySchema = z.object({
  lat: z.number().optional(),
  lng: z.number().optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const body = bodySchema.safeParse(await req.json().catch(() => ({})));
  const { lat, lng } = body.success ? body.data : {};

  const settings = await getCompanySettings(session.companyId);
  const now = new Date();
  const dateOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const existing = await db.attendanceRecord.findUnique({
    where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
  });
  if (existing?.checkInAt) return jsonError("You have already checked in today");

  const shift = await resolveShift(session.companyId, session.employeeId, now);
  const holiday = await isHoliday(session.companyId, dateOnly);

  // Count late marks already recorded this month (for escalation)
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const lateCount = await db.attendanceRecord.count({
    where: { employeeId: session.employeeId, status: "LATE", date: { gte: monthStart } },
  });

  let late = { lateMinutes: 0, isLate: false, isEscalation: false, effectiveLateMinutes: 0 };
  if (shift && !holiday) {
    late = computeLateArrival(parseHHMM(shift.startTime), now, settings.lateRules, lateCount);
  }

  // Geo-fence validation (soft check: flagged in notes, punch allowed)
  let note: string | null = null;
  if (lat != null && lng != null) {
    const employee = await db.employee.findUnique({
      where: { id: session.employeeId },
      include: { location: true },
    });
    if (employee?.location?.geoLat != null && employee.location.geoLng != null) {
      const dist = distanceMeters(lat, lng, employee.location.geoLat, employee.location.geoLng);
      if (dist > employee.location.geoFenceRadiusM) {
        note = `Punched ${dist}m outside the geo-fence of ${employee.location.name}`;
      }
    }
  }

  const record = await db.attendanceRecord.upsert({
    where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
    create: {
      companyId: session.companyId,
      employeeId: session.employeeId,
      date: dateOnly,
      shiftTypeId: shift?.id,
      checkInAt: now,
      checkInGeoLat: lat,
      checkInGeoLng: lng,
      source: "PWA",
      status: holiday ? "HOLIDAY" : late.isLate ? "LATE" : "PRESENT",
      lateMinutes: late.lateMinutes,
      notes: [note, late.isEscalation ? `Late-mark escalation: ${lateCount + 1} this month` : null]
        .filter(Boolean)
        .join("; ") || null,
    },
    update: {
      checkInAt: now,
      checkInGeoLat: lat,
      checkInGeoLng: lng,
      status: holiday ? "HOLIDAY" : late.isLate ? "LATE" : "PRESENT",
      lateMinutes: late.lateMinutes,
    },
    include: { shiftType: true },
  });

  return Response.json({ record, late });
});
