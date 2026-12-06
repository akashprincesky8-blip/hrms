import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { computePunchPair, getCompanySettings, resolveShift } from "@/lib/attendance";

/** GET: pending regularizations (approvers) or my own requests. */
export const GET = handle(async () => {
  const session = await requireAuth();
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);

  const requests = await db.regularizationRequest.findMany({
    where: isApprover
      ? { employee: { companyId: session.companyId }, status: "PENDING" }
      : { employeeId: session.employeeId ?? "" },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
    },
    orderBy: { createdAt: "desc" },
    take: 200,
  });
  return Response.json({ requests, isApprover });
});

const createSchema = z.object({
  date: z.string(),
  checkIn: z.string().regex(/^\d{2}:\d{2}$/),
  checkOut: z.string().regex(/^\d{2}:\d{2}$/),
  reason: z.string().min(3),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid regularization request");

  const d = parsed.data;
  const date = new Date(`${d.date}T00:00:00`);
  const dayStart = new Date(`${d.date}T${d.checkIn}:00`);
  const dayEnd = new Date(`${d.date}T${d.checkOut}:00`);
  if (dayEnd <= dayStart) return jsonError("Check-out must be after check-in");

  const request = await db.regularizationRequest.upsert({
    where: { employeeId_date: { employeeId: session.employeeId, date } },
    create: {
      employeeId: session.employeeId,
      date,
      checkInAt: dayStart,
      checkOutAt: dayEnd,
      reason: d.reason,
    },
    update: { checkInAt: dayStart, checkOutAt: dayEnd, reason: d.reason, status: "PENDING" },
  });
  return Response.json({ request }, { status: 201 });
});

const reviewSchema = z.object({
  id: z.string(),
  status: z.enum(["APPROVED", "REJECTED"]),
  note: z.string().optional(),
});

/** PATCH: approve/reject — approval writes the regularized attendance record. */
export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const parsed = reviewSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid review");

  const { id, status, note } = parsed.data;
  const request = await db.regularizationRequest.findUnique({ where: { id } });
  if (!request) return jsonError("Request not found", 404);

  const updated = await db.regularizationRequest.update({
    where: { id },
    data: {
      status,
      reviewerId: session.employeeId,
      reviewedAt: new Date(),
      reviewNote: note,
    },
  });

  if (status === "APPROVED") {
    const settings = await getCompanySettings(session.companyId);
    const shift = await resolveShift(session.companyId, request.employeeId, request.date);
    const dateOnly = new Date(request.date.getFullYear(), request.date.getMonth(), request.date.getDate());

    const monthStart = new Date(request.date.getFullYear(), request.date.getMonth(), 1);
    const priorLateCount = await db.attendanceRecord.count({
      where: { employeeId: request.employeeId, status: "LATE", date: { gte: monthStart, lt: dateOnly } },
    });

    const computed = await computePunchPair({
      companyId: session.companyId,
      employeeId: request.employeeId,
      date: request.date,
      shift,
      checkInAt: request.checkInAt,
      checkOutAt: request.checkOutAt,
      settings,
      existingLateCountThisMonth: priorLateCount,
    });

    const record = await db.attendanceRecord.upsert({
      where: { employeeId_date: { employeeId: request.employeeId, date: dateOnly } },
      create: {
        companyId: session.companyId,
        employeeId: request.employeeId,
        date: dateOnly,
        shiftTypeId: shift?.id,
        checkInAt: request.checkInAt,
        checkOutAt: request.checkOutAt,
        source: "MANUAL",
        status: computed.status,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes,
        workedMinutes: computed.workedMinutes,
        otMinutes: computed.otMinutes,
        isRegularized: true,
        notes: `Regularized: ${request.reason}`,
      },
      update: {
        checkInAt: request.checkInAt,
        checkOutAt: request.checkOutAt,
        status: computed.status,
        lateMinutes: computed.lateMinutes,
        earlyLeaveMinutes: computed.earlyLeaveMinutes,
        workedMinutes: computed.workedMinutes,
        otMinutes: computed.otMinutes,
        isRegularized: true,
        notes: `Regularized: ${request.reason}`,
      },
    });

    if (computed.otMinutes > 0) {
      await db.overtimeLog.upsert({
        where: { employeeId_date: { employeeId: request.employeeId, date: dateOnly } },
        create: {
          companyId: session.companyId,
          employeeId: request.employeeId,
          date: dateOnly,
          shiftTypeId: shift?.id,
          otType: computed.otType ?? "WEEKDAY",
          actualMinutes: computed.otMinutes,
          multiplier: computed.otMultiplier,
          status: settings.otRules.requirePreApproval ? "AUTO_DRAFT" : "APPROVED",
          approvedAt: settings.otRules.requirePreApproval ? null : new Date(),
        },
        update: { actualMinutes: computed.otMinutes, otType: computed.otType ?? "WEEKDAY", multiplier: computed.otMultiplier },
      });
    }
    return Response.json({ request: updated, record });
  }

  return Response.json({ request: updated });
});
