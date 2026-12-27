import { leaveCalendar } from "@/lib/workforce";
import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { getCompanySettings, isRangeInLockedPayroll, PAYROLL_LOCKED_MESSAGE } from "@/lib/attendance";
import { dateOnlySchema } from "@/lib/validation";
import { dateOnlyInTimeZone, parseDateOnly } from "@/lib/utils";
import {
  availableOf, balanceRowsByYear, chargeableLeaveDays, ensureLeaveBalance, firstAccrualYear,
  leaveTypeTerms, recomputeCarryForward, resolveOpeningBalance, syncedEntitled,
} from "@/lib/leave";
import { notifyRequestApprovers } from "@/lib/notify";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { allOf, approverEmployeeWhere, scopedEmployeeWhere } from "@/lib/plant-scope";
import { withTxRetry } from "@/lib/tx-retry";
import { attendanceLockedMessage, lockedAttendanceMonth } from "@/lib/attendance-lock";

/** Pending approvals are listed in full up to this many (the count is always exact). */
const PENDING_LIMIT = 1000;
const DEFAULT_PAGE_SIZE = 50;

const requestInclude = {
  employee: { select: { firstName: true, lastName: true, employeeCode: true } },
  leaveType: true,
} as const;

/**
 * GET /api/leave — the viewer's balances, their leave history (paginated
 * with ?page=&pageSize=) and, for approvers, every pending request they may
 * decide. Approvers see requests of the employees their leave.approve scope
 * covers (managers: their team), narrowed to their plants; their own
 * requests are always listed.
 */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const approveScope = await permissionScope(session, "leave.approve");
  const isApprover = approveScope !== "NONE";
  const settings = await getCompanySettings(session.companyId);
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const year = today.getUTCFullYear();
  const url = new URL(req.url);
  const page = Math.max(1, Math.floor(Number(url.searchParams.get("page")) || 1));
  const pageSize = Math.min(200, Math.max(1, Math.floor(Number(url.searchParams.get("pageSize")) || DEFAULT_PAGE_SIZE)));
  const me = session.employeeId ?? "";

  const scopedEmployees: Prisma.EmployeeWhereInput | null = isApprover
    ? { companyId: session.companyId, ...allOf(await approverEmployeeWhere(session), await scopedEmployeeWhere(session, approveScope)) }
    : null;
  const historyWhere: Prisma.LeaveRequestWhereInput = scopedEmployees
    ? { OR: [{ employeeId: me, employee: { companyId: session.companyId } }, { employee: scopedEmployees }] }
    : { employeeId: me, employee: { companyId: session.companyId } };
  const pendingWhere: Prisma.LeaveRequestWhereInput = scopedEmployees
    ? { status: "PENDING", employee: scopedEmployees, ...(me ? { employeeId: { not: me } } : {}) }
    : { id: { in: [] } };

  const [leaveTypes, balances, requests, total, pending, pendingCount, credits] = await Promise.all([
    db.leaveType.findMany({ where: { companyId: session.companyId }, orderBy: { code: "asc" } }),
    session.employeeId ? db.leaveBalance.findMany({
      where: { employeeId: session.employeeId, year }, include: { leaveType: true },
    }) : Promise.resolve([]),
    db.leaveRequest.findMany({ where: historyWhere, include: requestInclude, orderBy: [{ createdAt: "desc" }, { id: "desc" }], skip: (page - 1) * pageSize, take: pageSize }),
    db.leaveRequest.count({ where: historyWhere }),
    isApprover ? db.leaveRequest.findMany({ where: pendingWhere, include: requestInclude, orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: PENDING_LIMIT }) : Promise.resolve([]),
    isApprover ? db.leaveRequest.count({ where: pendingWhere }) : Promise.resolve(0),
    session.employeeId ? db.compOffCredit.findMany({
      where: { companyId: session.companyId, employeeId: session.employeeId, expiresOn: { gte: today } },
      orderBy: [{ expiresOn: "asc" }, { earnedOn: "asc" }], take: 50,
    }) : Promise.resolve([]),
  ]);

  const employee = session.employeeId
    ? await db.employee.findUnique({ where: { id: session.employeeId }, select: { dateOfJoining: true, createdAt: true } })
    : null;
  const doj = employee?.dateOfJoining ?? new Date(Date.UTC(year, 0, 1));
  // MONTHLY types show what has accrued so far, even before the stored row catches up.
  const stored = balances.map((b) => ({ ...b, entitled: String(syncedEntitled(leaveTypeTerms(b.leaveType), year, doj, Number(b.entitled), today)) }));

  // A balance row is only written on the first application of the year (or
  // by the leave-year-end job), so show every other leave type with the
  // opening balance it would get.
  let allBalances: unknown[] = stored;
  const missing = leaveTypes.filter((type) => !balances.some((b) => b.leaveTypeId === type.id));
  if (session.employeeId && missing.length) {
    const prior = await db.leaveBalance.findMany({ where: { employeeId: session.employeeId, year: { lt: year }, leaveTypeId: { in: missing.map((t) => t.id) } } });
    const projected = missing.map((type) => {
      const opening = resolveOpeningBalance(
        leaveTypeTerms(type),
        year,
        doj,
        balanceRowsByYear(prior.filter((b) => b.leaveTypeId === type.id)),
        firstAccrualYear(employee, year),
        today,
      );
      return { id: `projected-${type.id}`, year, leaveTypeId: type.id, entitled: String(opening.entitled), carriedForward: String(opening.carriedForward), used: "0", pending: "0", leaveType: type, projected: true };
    });
    allBalances = [...stored, ...projected].sort((a, b) => a.leaveType.code.localeCompare(b.leaveType.code));
  }

  const compOffExpiring = credits
    .map((c) => ({ leaveTypeId: c.leaveTypeId, earnedOn: c.earnedOn, expiresOn: c.expiresOn, days: Math.round((Number(c.days) - Number(c.usedDays) - Number(c.expiredDays)) * 100) / 100 }))
    .filter((c) => c.days > 0);

  return Response.json({
    leaveTypes, balances: allBalances, requests, total, page, pageSize,
    pending, pendingCount, isApprover,
    canReverseApproved: ["ADMIN", "HR"].includes(session.role) && isApprover,
    // Leave documents open for HR / admin only (GET /api/documents), not for managers.
    canOpenAttachments: ["ADMIN", "HR"].includes(session.role),
    viewerEmployeeId: session.employeeId, year, compOffExpiring,
  });
});

const applySchema = z.object({
  leaveTypeId: z.string().min(1), startDate: dateOnlySchema, endDate: dateOnlySchema,
  isHalfDay: z.boolean().default(false), reason: z.string().min(3).max(500),
  /** A document the employee uploaded (POST /api/documents) for a leave type that needs one. */
  documentId: z.string().min(1).max(64).optional(),
});

/** Every "YYYY-MM-01" from start's month to end's month. */
function monthsOf(start: Date, end: Date) {
  const out: Date[] = [];
  for (let d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)); d <= end; d = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))) out.push(d);
  return out;
}

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "leave.apply");
  if (!session.employeeId) return jsonError("No employee profile linked to this account", 400);
  const employeeId = session.employeeId;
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
  // A locked attendance month cannot take new leave: its approval would be refused later.
  for (const month of monthsOf(start, end)) {
    const locked = await lockedAttendanceMonth(db, session.companyId, employeeId, month);
    if (locked) return jsonError(attendanceLockedMessage(locked), 409);
  }
  // A full day of leave on a day the employee already punched in is a contradiction.
  if (!input.isHalfDay) {
    const worked = await db.attendanceRecord.findFirst({
      // A day demoted to ABSENT (below the half-day minimum) was not worked: leave may cover it.
      where: { employeeId, date: { gte: start, lte: end }, checkInAt: { not: null }, status: { in: ["PRESENT", "LATE", "HALF_DAY"] } },
      select: { date: true }, orderBy: { date: "asc" },
    });
    if (worked) {
      return jsonError(`You punched in on ${worked.date.toISOString().slice(0, 10)}. Apply half-day leave for that day, or ask HR to correct the attendance first.`, 409);
    }
  }
  let attachmentUrl: string | null = null;
  if (leaveType.requiresDocument) {
    if (!input.documentId) return jsonError(`${leaveType.name} needs a supporting document (for example a medical certificate). Attach it to apply.`);
    const document = await db.document.findFirst({
      where: { id: input.documentId, companyId: session.companyId, ownerKind: "EMPLOYEE", employeeId },
      select: { id: true },
    });
    if (!document) return jsonError("Attach the document again: the uploaded file was not found", 400);
    attachmentUrl = `/api/documents?id=${document.id}`;
  }
  const workingDays = await leaveCalendar(session.companyId, employeeId, start, end, settings.weekOffDay);
  const days = chargeableLeaveDays(workingDays, { sandwichRule: leaveType.sandwichRule, isHalfDay: input.isHalfDay });
  if (days <= 0) return jsonError("The selected range contains no working days");
  const year = start.getUTCFullYear();
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);

  const request = await withTxRetry(() => db.$transaction(async (tx) => {
    const overlap = await tx.leaveRequest.findFirst({
      where: { employeeId, status: { in: ["PENDING", "APPROVED"] }, startDate: { lte: end }, endDate: { gte: start } },
      select: { id: true },
    });
    if (overlap) throw new ApiError(409, "This request overlaps an existing pending or approved leave");
    // First balance of the year: accrual proration for mid-year joiners and
    // last year's unused days carried forward (MONTHLY: accrued so far).
    const balance = await ensureLeaveBalance(tx, employeeId, leaveType, year, today);
    const available = availableOf(balance);
    if (days > available) throw new ApiError(400, `Insufficient balance: available ${available} days`);
    const created = await tx.leaveRequest.create({
      data: {
        employeeId, leaveTypeId: leaveType.id, startDate: start, endDate: end,
        days, isHalfDay: input.isHalfDay, reason: input.reason, status: "PENDING", attachmentUrl,
      },
      include: { leaveType: true },
    });
    await tx.leaveBalance.update({ where: { id: balance.id }, data: { pending: { increment: days } } });
    // Days already carried into a later year (and taken there) cannot be spent twice.
    const overdrawn = await recomputeCarryForward(tx, employeeId, leaveType.id, year, today);
    if (overdrawn.length) {
      throw new ApiError(400, `Insufficient balance: these days were already carried forward to ${overdrawn[0].year} and taken there`);
    }
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "LEAVE_REQUESTED", entity: "LeaveRequest", entityId: created.id, metaJson: { days: Number(created.days), leaveTypeId: leaveType.id, sandwichRule: leaveType.sandwichRule } } });
    // The reason stays out of the alert: it can be medical or personal.
    await notifyRequestApprovers(tx, session.companyId, employeeId, {
      title: `${session.name} applied for ${leaveType.name}`,
      body: `${input.startDate === input.endDate ? input.startDate : `${input.startDate} to ${input.endDate}`} · ${days} ${days === 1 ? "day" : "days"}${input.isHalfDay ? " (half day)" : ""}`,
      link: "/leave", type: "APPROVAL",
    });
    return created;
  }, { isolationLevel: "Serializable" }));

  return Response.json({ request }, { status: 201 });
});
