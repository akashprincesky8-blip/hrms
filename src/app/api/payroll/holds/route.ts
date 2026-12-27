import { z } from "zod";
import type { Prisma, SalaryHoldStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { monthSchema, validMonth } from "@/lib/validation";
import { approvalPeople } from "@/lib/approvals";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { HOLD_STATUS_LABELS, LIVE_HOLD_STATUSES, requestHold } from "@/lib/salary-hold";
import "@/lib/handlers/salary-hold";

/** Salary holds of the viewer's plants (payroll.hold), optionally for one month or status. */

const STATUSES = Object.keys(HOLD_STATUS_LABELS) as SalaryHoldStatus[];

export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "payroll.hold");
  const url = new URL(req.url);
  const month = url.searchParams.get("month") || "";
  const status = url.searchParams.get("status") || "";
  const live = url.searchParams.get("live") === "1";
  if (month && !validMonth(month)) return jsonError("Month must be in YYYY-MM format");
  if (status && !(STATUSES as string[]).includes(status)) return jsonError(`status must be one of ${STATUSES.join(", ")}`);
  const employeeWhere = await scopedEmployeeWhere(session, scope);
  const showPay = (await permissionScope(session, "employees.pay.view")) !== "NONE";
  const where: Prisma.SalaryHoldWhereInput = {
    companyId: session.companyId, employee: { AND: [{ companyId: session.companyId }, employeeWhere] },
    ...(month ? { month } : {}),
    // "Withheld or waiting" also keeps a released hold until its payment is recorded.
    ...(status ? { status: status as SalaryHoldStatus } : live ? { OR: [{ status: { in: [...LIVE_HOLD_STATUSES] } }, { status: "RELEASED", paidOn: null }] } : {}),
  };
  const rows = await db.salaryHold.findMany({
    where,
    include: {
      employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, location: { select: { name: true } } } },
      payslip: { select: { id: true, netPay: true, payrollRun: { select: { status: true, paidAt: true } } } },
    },
    orderBy: [{ month: "desc" }, { createdAt: "desc" }],
    take: 500,
  });
  const people = await approvalPeople(session.companyId, rows.flatMap((r) => [r.requestedById, r.releasedById]));
  const holds = rows.map((row) => ({
    id: row.id, month: row.month, status: row.status, statusLabel: HOLD_STATUS_LABELS[row.status], reason: row.reason, releaseReason: row.releaseReason,
    employee: { id: row.employee.id, employeeCode: row.employee.employeeCode, name: `${row.employee.firstName} ${row.employee.lastName}`.trim(), location: row.employee.location?.name ?? null },
    netPay: showPay && row.payslip ? Number(row.payslip.netPay.toString()) : null,
    payrollStatus: row.payslip ? (row.payslip.payrollRun.paidAt ? "PAID" : row.payslip.payrollRun.status) : null,
    requestedBy: people[row.requestedById]?.name ?? null, createdAt: row.createdAt,
    releasedBy: row.releasedById ? people[row.releasedById]?.name ?? null : null, releasedAt: row.releasedAt,
    paymentRef: row.paymentRef, paidOn: row.paidOn,
    holdApprovalId: row.holdApprovalId, releaseApprovalId: row.releaseApprovalId,
    mine: row.requestedById === session.sub,
  }));
  const employees = await db.employee.findMany({
    where: { AND: [{ companyId: session.companyId, status: { not: "EXITED" } }, employeeWhere, ...(session.employeeId ? [{ id: { not: session.employeeId } }] : [])] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true },
    orderBy: { employeeCode: "asc" }, take: 2000,
  });
  return Response.json({
    holds,
    employees: employees.map((e) => ({ id: e.id, employeeCode: e.employeeCode, name: `${e.firstName} ${e.lastName}`.trim() })),
    statuses: STATUSES.map((value) => ({ value, label: HOLD_STATUS_LABELS[value] })),
    viewer: { role: session.role, admin: session.role === "ADMIN" },
  });
});

const schema = z.object({
  employeeId: z.string().min(1).max(64),
  month: monthSchema,
  reason: z.string().trim().min(10, "Reason must be at least 10 characters").max(1000),
});

export const POST = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "payroll.hold");
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the hold details"));
  const d = parsed.data;
  const visible = await db.employee.findFirst({ where: { AND: [{ id: d.employeeId, companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] }, select: { id: true } });
  if (!visible) return jsonError("Employee not found", 404);
  const hold = await db.$transaction((tx) => requestHold(tx, session, { employeeId: visible.id, month: d.month, reason: d.reason }));
  return Response.json({ hold }, { status: 201 });
});
