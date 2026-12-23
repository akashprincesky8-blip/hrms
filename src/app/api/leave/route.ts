import { teamScope, leaveCalendar } from "@/lib/workforce";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { getCompanySettings, isRangeInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly, todayISO } from "@/lib/utils";
import { resolveOpeningBalance, type PriorBalanceLike } from "@/lib/leave";
import { notifyRequestApprovers } from "@/lib/notify";

export const GET = handle(async () => {
  const session = await requireAuth();
  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const settings = await getCompanySettings(session.companyId);
  const year = Number(todayISO(new Date(), settings.timezone).slice(0, 4));

  const [leaveTypes, balances, requests] = await Promise.all([
    db.leaveType.findMany({ where: { companyId: session.companyId }, orderBy: { code: "asc" } }),
    session.employeeId ? db.leaveBalance.findMany({
      where: { employeeId: session.employeeId, year }, include: { leaveType: true },
    }) : Promise.resolve([]),
    db.leaveRequest.findMany({
      where: isApprover ? { employee: { companyId: session.companyId, AND: teamScope(session) } } : { employeeId: session.employeeId ?? "" },
      include: {
        employee: { select: { firstName: true, lastName: true, employeeCode: true } },
        leaveType: true,
      },
      orderBy: { createdAt: "desc" }, take: 200,
    }),
  ]);

  // A balance row is only written on the first application of the year, so
  // show every other leave type with the opening balance it would get.
  let allBalances: unknown[] = balances;
  const missing = leaveTypes.filter((type) => !balances.some((b) => b.leaveTypeId === type.id));
  if (session.employeeId && missing.length) {
    const [employee, prior] = await Promise.all([
      db.employee.findUnique({ where: { id: session.employeeId }, select: { dateOfJoining: true, createdAt: true } }),
      db.leaveBalance.findMany({ where: { employeeId: session.employeeId, year: { lt: year }, leaveTypeId: { in: missing.map((t) => t.id) } } }),
    ]);
    const projected = missing.map((type) => {
      const opening = resolveOpeningBalance(
        leaveTypeTerms(type),
        year,
        employee?.dateOfJoining ?? new Date(Date.UTC(year, 0, 1)),
        rowsByYear(prior.filter((b) => b.leaveTypeId === type.id)),
        firstAccrualYear(employee, year),
      );
      return { id: `projected-${type.id}`, year, leaveTypeId: type.id, entitled: String(opening.entitled), carriedForward: String(opening.carriedForward), used: "0", pending: "0", leaveType: type, projected: true };
    });
    allBalances = [...balances, ...projected].sort((a, b) => a.leaveType.code.localeCompare(b.leaveType.code));
  }

  return Response.json({ leaveTypes, balances: allBalances, requests, pending: isApprover ? requests.filter((r) => r.status === "PENDING" && r.employeeId !== session.employeeId) : [], isApprover, canReverseApproved: ["ADMIN", "HR"].includes(session.role), viewerEmployeeId: session.employeeId, year });
});

type LeaveTypeRow = { annualQuota: unknown; accrualPerMonth: unknown; isCarryForward: boolean; maxCarryForward: unknown };
type BalanceRow = { year: number; entitled: unknown; carriedForward: unknown; used: unknown; pending: unknown };

function leaveTypeTerms(type: LeaveTypeRow) {
  return {
    annualQuota: Number(type.annualQuota),
    accrualPerMonth: Number(type.accrualPerMonth),
    isCarryForward: type.isCarryForward,
    maxCarryForward: Number(type.maxCarryForward),
  };
}

function rowsByYear(rows: BalanceRow[]) {
  return new Map<number, PriorBalanceLike>(
    rows.map((b) => [b.year, { entitled: Number(b.entitled), carriedForward: Number(b.carriedForward), used: Number(b.used), pending: Number(b.pending) }]),
  );
}

/**
 * Earliest year a balance can accrue: the joining year, but never before the
 * employee was added to Nypun HRMS (earlier years were tracked elsewhere).
 */
function firstAccrualYear(employee: { dateOfJoining: Date; createdAt: Date } | null, year: number) {
  if (!employee) return year;
  return Math.max(employee.dateOfJoining.getUTCFullYear(), employee.createdAt.getUTCFullYear());
}

const applySchema = z.object({
  leaveTypeId: z.string().min(1), startDate: dateOnlySchema, endDate: dateOnlySchema,
  isHalfDay: z.boolean().default(false), reason: z.string().min(3).max(500),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const parsed = applySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid leave application"));
  const input = parsed.data;
  const start = parseDateOnly(input.startDate)!;
  const end = parseDateOnly(input.endDate)!;
  if (end < start) return jsonError("End date must be on or after start date");
  if (start.getUTCFullYear() !== end.getUTCFullYear()) return jsonError("A leave request cannot span calendar years; submit one request per year");
  if (input.isHalfDay && start.getTime() !== end.getTime()) return jsonError("Half-day leave must use the same start and end date");
  if (await isRangeInLockedPayroll(session.companyId, start, end)) return jsonError(PAYROLL_LOCKED_MESSAGE, 409);

  const [leaveType, settings] = await Promise.all([
    db.leaveType.findFirst({ where: { id: input.leaveTypeId, companyId: session.companyId } }),
    getCompanySettings(session.companyId),
  ]);
  if (!leaveType) return jsonError("Leave type not found", 404);
  const workingDays = (await leaveCalendar(session.companyId,session.employeeId,start,end,settings.weekOffDay)).length;
  const days = input.isHalfDay ? (workingDays ? 0.5 : 0) : workingDays;
  if (days <= 0) return jsonError("The selected range contains no working days");
  const year = start.getUTCFullYear();

  const request = await db.$transaction(async (tx) => {
    const overlap = await tx.leaveRequest.findFirst({
      where: { employeeId: session.employeeId!, status: { in: ["PENDING", "APPROVED"] }, startDate: { lte: end }, endDate: { gte: start } },
      select: { id: true },
    });
    if (overlap) throw new ApiError(409, "This request overlaps an existing pending or approved leave");
    let balance = await tx.leaveBalance.findUnique({
      where: { employeeId_leaveTypeId_year: { employeeId: session.employeeId!, leaveTypeId: leaveType.id, year } },
    });
    if (!balance) {
      // First balance of the year: apply monthly-accrual proration for
      // mid-year joiners and carry forward last year's unused days.
      const [employee, prior] = await Promise.all([
        tx.employee.findUnique({ where: { id: session.employeeId! }, select: { dateOfJoining: true, createdAt: true } }),
        tx.leaveBalance.findMany({
          where: { employeeId: session.employeeId!, leaveTypeId: leaveType.id, year: { lt: year } },
        }),
      ]);
      const opening = resolveOpeningBalance(
        leaveTypeTerms(leaveType),
        year,
        employee?.dateOfJoining ?? new Date(Date.UTC(year, 0, 1)),
        rowsByYear(prior),
        firstAccrualYear(employee, year),
      );
      balance = await tx.leaveBalance.create({
        data: {
          employeeId: session.employeeId!, leaveTypeId: leaveType.id, year,
          entitled: opening.entitled, carriedForward: opening.carriedForward,
        },
      });
    }
    const available = Number(balance.entitled) + Number(balance.carriedForward) - Number(balance.used) - Number(balance.pending);
    if (days > available) throw new Error(`INSUFFICIENT_LEAVE:${available}`);
    const created = await tx.leaveRequest.create({
      data: {
        employeeId: session.employeeId!, leaveTypeId: leaveType.id, startDate: start, endDate: end,
        days, isHalfDay: input.isHalfDay, reason: input.reason, status: "PENDING",
      },
      include: { leaveType: true },
    });
    await tx.leaveBalance.update({ where: { id: balance.id }, data: { pending: { increment: days } } });
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "LEAVE_REQUESTED", entity: "LeaveRequest", entityId: created.id, metaJson: { days: Number(created.days), leaveTypeId: leaveType.id } } });
    // The reason stays out of the alert: it can be medical or personal.
    await notifyRequestApprovers(tx, session.companyId, session.employeeId!, {
      title: `${session.name} applied for ${leaveType.name}`,
      body: `${input.startDate === input.endDate ? input.startDate : `${input.startDate} to ${input.endDate}`} · ${days} ${days === 1 ? "day" : "days"}${input.isHalfDay ? " (half day)" : ""}`,
      link: "/leave", type: "APPROVAL",
    });
    return created;
  }, { isolationLevel: "Serializable" }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "";
    if (message.startsWith("INSUFFICIENT_LEAVE:")) {
      const available = message.split(":")[1];
      throw new ApiError(400, `Insufficient balance: available ${available} days`);
    }
    throw error;
  });

  return Response.json({ request }, { status: 201 });
});
