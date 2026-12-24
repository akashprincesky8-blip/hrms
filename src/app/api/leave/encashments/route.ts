import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { cancelApproval, startApproval } from "@/lib/approvals";
import { getCompanySettings } from "@/lib/attendance";
import {
  computeEncashment, daysInMonth, encashableBalance, encashmentLimitError, financialYear, loadPolicies, lockBalanceRow, wagesOn,
} from "@/lib/encashment";
import { LEAVE_ENCASHMENT_ENTITY } from "@/lib/handlers/leave-encashment";
import { recomputeCarryForward } from "@/lib/leave";
import { withTxRetry } from "@/lib/tx-retry";
import { personName } from "@/lib/notify";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { allOf, scopedEmployeeWhere } from "@/lib/plant-scope";
import { dateOnlyInTimeZone, MONTH_RE } from "@/lib/utils";

/**
 * In-service leave encashment.
 *   GET   ?employee=CODE (HR) -> rows in scope, encashable types, balances and day rate
 *   POST  request: own (leave.encashment.request) or for another employee (leave.encashment.manage)
 *   PATCH cancel a pending request (requester or administrator, through the approval engine)
 */

type Session = Awaited<ReturnType<typeof requireAuth>>;

async function scopes(session: Session) {
  const [own, manage] = await Promise.all([
    permissionScope(session, "leave.encashment.request"),
    permissionScope(session, "leave.encashment.manage"),
  ]);
  return { own: own !== "NONE" && !!session.employeeId, manage: manage === "NONE" ? null : manage };
}

/** Employees whose encashments the session may see. */
async function visibleEmployees(session: Session, s: Awaited<ReturnType<typeof scopes>>): Promise<Prisma.EmployeeWhereInput> {
  const parts: Prisma.EmployeeWhereInput[] = [];
  if (s.own) parts.push({ id: session.employeeId! });
  if (s.manage) parts.push(await scopedEmployeeWhere(session, s.manage));
  // An empty fragment means "everyone in the company"; it would not match inside OR.
  if (parts.some((p) => Object.keys(p).length === 0)) return {};
  return parts.length === 1 ? parts[0] : { OR: parts };
}

async function today(companyId: string) {
  return dateOnlyInTimeZone(new Date(), (await getCompanySettings(companyId)).timezone);
}

/** Encashable balances with the day rate, for one employee. Pay data: only for self or with manage permission. */
async function balancesFor(employeeId: string, companyId: string, on: Date) {
  const [types, policies] = await Promise.all([
    db.leaveType.findMany({ where: { companyId, isEncashable: true }, orderBy: { code: "asc" } }),
    loadPolicies(db, companyId),
  ]);
  let rate: { ratePerDay: number; formula: string } | null = null;
  let wageError: string | null = null;
  try {
    const wages = await wagesOn(db, employeeId, on);
    const r = computeEncashment({ basic: wages.basic, components: wages.components, policy: policies.encashment, workingDaysPerMonth: policies.workingDaysPerMonth, days: 1, monthDays: daysInMonth(on) });
    rate = { ratePerDay: r.ratePerDay, formula: String(r.basisJson.formula) };
  } catch (error) {
    if (!(error instanceof ApiError)) throw error;
    wageError = error.message;
  }
  const balances = await Promise.all(types.map(async (type) => ({ leaveType: { id: type.id, code: type.code, name: type.name }, ...(await encashableBalance(db, employeeId, type.id, on)) })));
  return { balances, rate, wageError, policy: policies.encashment };
}

export const GET = handle(async (req) => {
  const session = await requireAuth();
  const s = await scopes(session);
  if (!s.own && !s.manage) await requirePermission(session, "leave.encashment.request", "OWN");
  const on = await today(session.companyId);
  const where = await visibleEmployees(session, s);
  const rows = await db.leaveEncashment.findMany({
    where: { companyId: session.companyId, employee: allOf({ companyId: session.companyId }, where) },
    include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true } }, leaveType: { select: { code: true, name: true } } },
    orderBy: { createdAt: "desc" }, take: 200,
  });
  const code = new URL(req.url).searchParams.get("employee")?.trim().toUpperCase();
  let subject: { id: string; employeeCode: string; firstName: string; lastName: string; status: string } | null = null;
  if (code) {
    if (!s.manage) await requirePermission(session, "leave.encashment.manage", "PLANT");
    subject = await db.employee.findFirst({
      where: { companyId: session.companyId, employeeCode: code, AND: [await scopedEmployeeWhere(session, s.manage!)] },
      select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true },
    });
    if (!subject) return jsonError("Employee not found", 404);
  } else if (s.own) {
    subject = await db.employee.findFirst({ where: { id: session.employeeId!, companyId: session.companyId }, select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true } });
  }
  return Response.json({
    rows, canRequest: s.own, canManage: !!s.manage, viewerEmployeeId: session.employeeId ?? null, viewerSub: session.sub, admin: session.role === "ADMIN",
    subject: subject ? { ...subject, ...(await balancesFor(subject.id, session.companyId, on)) } : null,
    month: on.toISOString().slice(0, 7),
  }, { headers: { "Cache-Control": "private, no-store" } });
});

const requestSchema = z.object({
  employeeCode: z.string().trim().min(1).max(50).optional(),
  leaveTypeId: z.string().trim().min(1),
  days: z.number().positive().max(366).multipleOf(0.5),
  payMonth: z.string().regex(MONTH_RE, "Pay month must be YYYY-MM").optional(),
  reason: z.string().trim().max(500).optional(),
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const parsed = requestSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the leave type and the number of days (in half days)"));
  const input = parsed.data;
  const on = await today(session.companyId);
  const month = on.toISOString().slice(0, 7);
  const payMonth = input.payMonth ?? month;
  const [y, m] = month.split("-").map(Number);
  const latest = `${y + 1}-${String(m).padStart(2, "0")}`;
  if (payMonth < month || payMonth > latest) return jsonError("Choose a pay month from this month up to twelve months ahead");

  // Own request, or HR preparing one for an employee in their scope.
  let employeeId: string;
  const own = session.employeeId ? await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { employeeCode: true } }) : null;
  if (!input.employeeCode || input.employeeCode.toUpperCase() === own?.employeeCode.toUpperCase()) {
    await requirePermission(session, "leave.encashment.request", "OWN");
    if (!session.employeeId) return jsonError("No employee profile linked to this account");
    employeeId = session.employeeId;
  } else {
    const scope = await requirePermission(session, "leave.encashment.manage", "PLANT");
    const target = await db.employee.findFirst({ where: { companyId: session.companyId, employeeCode: input.employeeCode.toUpperCase(), AND: [await scopedEmployeeWhere(session, scope)] }, select: { id: true } });
    if (!target) return jsonError("Employee not found", 404);
    employeeId = target.id;
  }

  const created = await withTxRetry(() => db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${employeeId} AND "companyId" = ${session.companyId} FOR UPDATE`;
    const employee = await tx.employee.findFirstOrThrow({ where: { id: employeeId, companyId: session.companyId } });
    if (employee.status === "EXITED") throw new ApiError(409, "This employee has exited: leave is encashed in the full and final settlement");
    const type = await tx.leaveType.findFirst({ where: { id: input.leaveTypeId, companyId: session.companyId } });
    if (!type) throw new ApiError(404, "Leave type not found");
    if (!type.isEncashable) throw new ApiError(409, `${type.name} is not encashable`);

    const year = on.getUTCFullYear();
    const balance = await lockBalanceRow(tx, employeeId, type.id, year);
    const available = (await encashableBalance(tx, employeeId, type.id, on)).available;
    const policies = await loadPolicies(tx, session.companyId);
    const earlier = await tx.leaveEncashment.aggregate({
      where: { employeeId, leaveTypeId: type.id, context: "IN_SERVICE", status: { in: ["PENDING", "APPROVED", "APPLIED"] }, basisJson: { path: ["leaveYear"], equals: year } },
      _sum: { days: true },
    });
    const limit = encashmentLimitError({ days: input.days, available, policy: policies.encashment, encashedThisYear: Number(earlier._sum.days ?? 0) });
    if (limit) throw new ApiError(409, limit);

    const wages = await wagesOn(tx, employeeId, on);
    const r = computeEncashment({ basic: wages.basic, components: wages.components, policy: policies.encashment, workingDaysPerMonth: policies.workingDaysPerMonth, days: input.days, monthDays: daysInMonth(on) });
    const row = await tx.leaveEncashment.create({
      data: {
        companyId: session.companyId, employeeId, leaveTypeId: type.id, context: "IN_SERVICE", fy: financialYear(on),
        days: input.days, ratePerDay: r.ratePerDay, amount: r.amount, requestedById: session.sub, status: "PENDING",
        basisJson: { ...r.basisJson, wageSource: wages.source, leaveYear: year, balanceBefore: available, payMonth, on: on.toISOString().slice(0, 10), ...(input.reason ? { reason: input.reason } : {}) },
      },
    });
    await tx.leaveBalance.update({ where: { id: balance.id }, data: { pending: { increment: input.days } } });
    // Reserved days no longer carry forward; days already carried and taken cannot be encashed.
    const overdrawn = await recomputeCarryForward(tx, employeeId, type.id, year, on);
    if (overdrawn.length) throw new ApiError(409, `These days were already carried forward to ${overdrawn[0].year} and taken there`);
    // The title is shown to approvers and in notifications: days only, never the amount.
    const approval = await startApproval(tx, {
      companyId: session.companyId, module: "LEAVE_ENCASHMENT", entityType: LEAVE_ENCASHMENT_ENTITY, entityId: row.id,
      title: `Leave encashment: ${personName(employee)} (${employee.employeeCode}) · ${input.days} day(s) ${type.code}`,
      requesterUserId: session.sub, subjectEmployeeId: employeeId, days: input.days,
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LEAVE_ENCASHMENT_REQUESTED", entity: LEAVE_ENCASHMENT_ENTITY, entityId: row.id,
      meta: { employeeId, leaveTypeId: type.id, days: input.days, amount: r.amount, payMonth, approvalRequestId: approval.id } }, tx);
    return tx.leaveEncashment.update({ where: { id: row.id }, data: { approvalRequestId: approval.id } });
  }, { isolationLevel: "Serializable" }));
  return Response.json({ encashment: created }, { status: 201 });
});

const cancelSchema = z.object({ id: z.string().trim().min(1), action: z.literal("cancel"), reason: z.string().trim().min(3).max(500) });

export const PATCH = handle(async (req) => {
  const session = await requireAuth();
  const parsed = cancelSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Give a reason for cancelling");
  const s = await scopes(session);
  if (!s.own && !s.manage) await requirePermission(session, "leave.encashment.request", "OWN");
  const row = await db.leaveEncashment.findFirst({
    where: { id: parsed.data.id, companyId: session.companyId, context: "IN_SERVICE", employee: allOf({ companyId: session.companyId }, await visibleEmployees(session, s)) },
  });
  if (!row) return jsonError("Leave encashment not found", 404);
  if (row.status !== "PENDING" || !row.approvalRequestId) return jsonError("Only a pending request can be cancelled", 409);
  await db.$transaction((tx) => cancelApproval(tx, { requestId: row.approvalRequestId!, session, reason: parsed.data.reason }));
  return Response.json({ encashment: await db.leaveEncashment.findUnique({ where: { id: row.id } }) });
});
