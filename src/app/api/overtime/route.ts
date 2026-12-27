import { z } from "zod";
import type { OvertimeStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE, resolveShift } from "@/lib/attendance";
import { assertAttendanceOpen } from "@/lib/attendance-lock";
import { permissionScope } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { monthStart, monthEnd, currentMonth, parseDateOnly } from "@/lib/utils";
import { dateOnlySchema, paginationMeta, parsePagination, validMonth } from "@/lib/validation";
import { writeAudit } from "@/lib/audit";
import { notifyRequestApprovers } from "@/lib/notify";
import { overtimeRate } from "./_lib";

/**
 * GET: my OT logs + policy + (for holders of overtime.approve) the team's
 * logs and the pending queue. The log list is the month's latest 300; the
 * pending queue is paginated (?page, ?pageSize; 50 per page by default).
 * Approvers see only the people their overtime.approve scope covers, within
 * their plant access.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  const page = parsePagination(url, { defaultPageSize: 50, maxPageSize: 200 });
  if (!page) return jsonError("Invalid page or pageSize");
  const scope = session.role === "CONTRACTOR" ? "NONE" : await permissionScope(session, "overtime.approve");
  const isApprover = scope !== "NONE" && scope !== "OWN";
  const days = { gte: monthStart(month), lte: monthEnd(month) };

  const employeeScope: Prisma.OvertimeLogWhereInput = isApprover
    ? { companyId: session.companyId, employee: await scopedEmployeeWhere(session, scope) }
    : { companyId: session.companyId, employeeId: session.employeeId ?? "" };

  const logs = await db.overtimeLog.findMany({
    where: { ...employeeScope, date: days },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      shiftType: true,
    },
    orderBy: { date: "desc" },
    take: 300,
  });

  // An approver's own overtime is reviewed by someone else, so it is never in
  // their own approval queue (the API refuses a self-review anyway).
  const pendingWhere: Prisma.OvertimeLogWhereInput = {
    ...employeeScope, date: days, status: { in: ["PENDING", "AUTO_DRAFT"] },
    ...(session.employeeId ? { NOT: { employeeId: session.employeeId } } : {}),
  };
  const [pendingTotal, pending] = isApprover
    ? await Promise.all([
      db.overtimeLog.count({ where: pendingWhere }),
      db.overtimeLog.findMany({
        where: pendingWhere,
        include: { employee: { select: { firstName: true, lastName: true, employeeCode: true } }, shiftType: true },
        orderBy: [{ date: "desc" }, { id: "asc" }], skip: page.skip, take: page.take,
      }),
    ])
    : [0, []];

  const paidableStatuses: OvertimeStatus[] = settings.otRules.requirePreApproval ? ["APPROVED", "PAID"] : ["AUTO_DRAFT", "APPROVED", "PAID"];
  // "Your OT usage" is always the viewer's own, also for approvers.
  const monthApprovedMinutes = await db.overtimeLog.aggregate({
    where: {
      companyId: session.companyId, employeeId: session.employeeId ?? "",
      date: days,
      status: { in: paidableStatuses },
    },
    _sum: { actualMinutes: true },
  });

  return Response.json({
    logs: logs.map((l) => ({ ...l, own: l.employeeId === session.employeeId })),
    pending,
    pendingMeta: paginationMeta(pendingTotal, page.page, page.pageSize),
    policy: settings.otRules,
    monthApprovedMinutes: monthApprovedMinutes._sum.actualMinutes ?? 0,
    isApprover,
    month,
  });
});

const createSchema = z.object({
  date: dateOnlySchema,
  plannedMinutes: z.number().int().min(15).max(12 * 60),
  reason: z.string().min(3),
});

/**
 * POST: employee requests overtime in advance. A day already worked (checked
 * out) is not "in advance": its overtime comes from the punches, and extra
 * time beyond the shift is asked for with an hour-extension request.
 */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid overtime request");

  const d = parsed.data;
  const employeeId = session.employeeId;
  const date = parseDateOnly(d.date)!;
  if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);
  await assertAttendanceOpen(db, session.companyId, employeeId, date);

  const existing = await db.overtimeLog.findUnique({
    where: { employeeId_date: { employeeId, date } },
  });
  if (existing) return jsonError("An overtime entry already exists for this date");
  const worked = await db.attendanceRecord.count({ where: { companyId: session.companyId, employeeId, date, checkOutAt: { not: null } } });
  if (worked) return jsonError("This day is already worked: its overtime comes from your punches. Ask for the extra time with an hour-extension request instead.", 409);
  // A full day of approved leave has no shift to work overtime after.
  const onLeave = await db.leaveRequest.findFirst({
    where: { employeeId, employee: { companyId: session.companyId }, status: "APPROVED", isHalfDay: false, startDate: { lte: date }, endDate: { gte: date } },
    select: { id: true },
  });
  if (onLeave) return jsonError("You are on approved leave on this date. Cancel the leave first to request overtime for it.", 409);

  const settings = await getCompanySettings(session.companyId);
  if (!settings.otRules.enabled) return jsonError("Overtime is disabled for this company");

  // Show the company's own rate on the request (checkout recalculates it from the actual punches).
  const shift = await resolveShift(session.companyId, employeeId, date);
  const { otType, multiplier } = await overtimeRate(session.companyId, employeeId, date, shift, settings);

  const log = await db.$transaction(async (tx) => {
    const log = await tx.overtimeLog.create({
      data: {
        companyId: session.companyId,
        employeeId,
        date,
        otType,
        multiplier,
        plannedMinutes: d.plannedMinutes,
        reason: d.reason,
        status: "PENDING",
      },
    });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "OVERTIME_REQUESTED",
      entity: "OvertimeLog", entityId: log.id, meta: { plannedMinutes: d.plannedMinutes },
    }, tx);
    await notifyRequestApprovers(tx, session.companyId, employeeId, {
      title: `${session.name} requested overtime for ${d.date}`,
      body: `${Math.floor(d.plannedMinutes / 60)}h ${d.plannedMinutes % 60}m planned`,
      link: "/overtime", type: "APPROVAL",
    });
    return log;
  });
  return Response.json({ log }, { status: 201 });
});
