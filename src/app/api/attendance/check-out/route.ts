import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { computePunchPair, getCompanySettings, resolveShift } from "@/lib/attendance";
import { minutesBetween } from "@/lib/utils";

const bodySchema = z.object({
  lat: z.number().optional(),
  lng: z.number().optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const body = bodySchema.safeParse(await req.json().catch(() => ({})));
  const { lat, lng } = body.success ? body.data : {};

  const now = new Date();
  const dateOnly = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  const record = await db.attendanceRecord.findUnique({
    where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
  });
  if (!record?.checkInAt) return jsonError("You have not checked in today");
  if (record.checkOutAt) return jsonError("You have already checked out today");

  const settings = await getCompanySettings(session.companyId);
  const shift = record.shiftTypeId
    ? await db.shiftType.findUnique({ where: { id: record.shiftTypeId } })
    : await resolveShift(session.companyId, session.employeeId, now);

  // Late marks already recorded this month (excluding today's own flag)
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const priorLateCount = await db.attendanceRecord.count({
    where: { employeeId: session.employeeId, status: "LATE", date: { gte: monthStart, lt: dateOnly } },
  });

  const computed = await computePunchPair({
    companyId: session.companyId,
    employeeId: session.employeeId,
    date: dateOnly,
    shift,
    checkInAt: record.checkInAt,
    checkOutAt: now,
    settings,
    existingLateCountThisMonth: priorLateCount,
  });

  // Persist the auto-detected overtime as a log (unique per employee+date)
  if (computed.otMinutes > 0 && settings.otRules.autoDetectFromAttendance) {
    await db.overtimeLog.upsert({
      where: { employeeId_date: { employeeId: session.employeeId, date: dateOnly } },
      create: {
        companyId: session.companyId,
        employeeId: session.employeeId,
        date: dateOnly,
        shiftTypeId: shift?.id,
        otType: computed.otType ?? "WEEKDAY",
        actualMinutes: computed.otMinutes,
        multiplier: computed.otMultiplier,
        status: settings.otRules.requirePreApproval ? "AUTO_DRAFT" : "APPROVED",
        approvedAt: settings.otRules.requirePreApproval ? null : now,
        reason: computed.notes,
      },
      update: {
        actualMinutes: computed.otMinutes,
        otType: computed.otType ?? "WEEKDAY",
        multiplier: computed.otMultiplier,
      },
    });
  }

  const updated = await db.attendanceRecord.update({
    where: { id: record.id },
    data: {
      checkOutAt: now,
      checkOutGeoLat: lat,
      checkOutGeoLng: lng,
      status: computed.status,
      lateMinutes: computed.lateMinutes,
      earlyLeaveMinutes: computed.earlyLeaveMinutes,
      workedMinutes: computed.workedMinutes,
      otMinutes: computed.otMinutes,
      notes: computed.notes,
    },
    include: { shiftType: true },
  });

  return Response.json({ record: updated, computed });
});

void minutesBetween;
