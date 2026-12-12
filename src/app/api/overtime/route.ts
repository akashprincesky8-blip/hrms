import { teamScope } from "@/lib/workforce";
import { z } from "zod";
import type { OvertimeStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
import { getCompanySettings, isDateInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { monthStart, monthEnd, currentMonth, parseDateOnly } from "@/lib/utils";
import { dateOnlySchema, validMonth } from "@/lib/validation";
import { writeAudit } from "@/lib/audit";

/** GET: my OT logs + policy + (for approvers) the pending queue. */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const url = new URL(req.url);
  const settings = await getCompanySettings(session.companyId);
  const month = url.searchParams.get("month") || currentMonth(new Date(), settings.timezone);
  if (!validMonth(month)) return jsonError("month must be a valid YYYY-MM value");
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);

  const employeeScope = isApprover
    ? { companyId: session.companyId, employee: teamScope(session) }
    : { employeeId: session.employeeId ?? "" };

  const logs = await db.overtimeLog.findMany({
    where: {
      ...employeeScope,
      date: { gte: monthStart(month), lte: monthEnd(month) },
    },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      shiftType: true,
    },
    orderBy: { date: "desc" },
    take: 300,
  });

  const pending = isApprover
    ? logs.filter((l) => l.status === "PENDING" || l.status === "AUTO_DRAFT")
    : [];

  const paidableStatuses: OvertimeStatus[] = settings.otRules.requirePreApproval ? ["APPROVED", "PAID"] : ["AUTO_DRAFT", "APPROVED", "PAID"];
  const monthApprovedMinutes = await db.overtimeLog.aggregate({
    where: {
      ...employeeScope,
      date: { gte: monthStart(month), lte: monthEnd(month) },
      status: { in: paidableStatuses },
    },
    _sum: { actualMinutes: true },
  });

  return Response.json({
    logs,
    pending,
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

/** POST: employee requests overtime in advance. */
export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid overtime request");

  const d = parsed.data;
  const date = parseDateOnly(d.date)!;
  if (await isDateInLockedPayroll(session.companyId, date)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);

  const existing = await db.overtimeLog.findUnique({
    where: { employeeId_date: { employeeId: session.employeeId, date } },
  });
  if (existing) return jsonError("An overtime entry already exists for this date");

  const settings = await getCompanySettings(session.companyId);
  if (!settings.otRules.enabled) return jsonError("Overtime is disabled for this company");

  const log = await db.$transaction(async (tx) => {
    const log = await tx.overtimeLog.create({
    data: {
      companyId: session.companyId,
      employeeId: session.employeeId!,
      date,
      plannedMinutes: d.plannedMinutes,
      reason: d.reason,
      status: "PENDING",
    },
  });
  await writeAudit({
    companyId: session.companyId, userId: session.sub, action: "OVERTIME_REQUESTED",
    entity: "OvertimeLog", entityId: log.id, meta: { plannedMinutes: d.plannedMinutes },
  }, tx);

    return log;
  });
  return Response.json({ log }, { status: 201 });
});
