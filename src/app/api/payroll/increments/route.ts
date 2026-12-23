import { z } from "zod";
import type { PayrollChangeStatus, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { logError } from "@/lib/logger";
import { permissionScope } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { INCREMENT_KINDS, KIND_LABELS, applyDueIncrements, proposeIncrement } from "@/lib/handlers/increment";

/**
 * Increment / promotion proposals.
 *
 * Visibility: payroll.increments.view decides whose proposals appear (TEAM for
 * managers). Pay figures (old/new basic, percent) and the reason are shown
 * only to viewers with employees.pay.view; everyone else sees only the
 * proposals they made themselves, without amounts or percent (a percent next
 * to the basic they typed would reveal the current basic); they do see their
 * own reason.
 */

const STATUSES = ["PENDING", "APPROVED", "APPLIED", "REJECTED", "CANCELLED"] as const satisfies readonly PayrollChangeStatus[];

export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const [viewScope, proposeScope, payScope, manageScope] = await Promise.all([
    permissionScope(session, "payroll.increments.view"), permissionScope(session, "payroll.increments.propose"),
    permissionScope(session, "employees.pay.view"), permissionScope(session, "compensation.manage"),
  ]);
  if (viewScope === "NONE" && proposeScope === "NONE") return jsonError("You do not have permission for this action", 403);
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "";
  if (status && !(STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${STATUSES.join(", ")}`);
  const q = url.searchParams.get("q")?.trim().slice(0, 80) || "";

  // Approved increments whose date has come take effect now (structure, designation).
  await db.$transaction((tx) => applyDueIncrements(tx, session.companyId)).catch((error) => logError("increments", error, { step: "applyDue" }));

  const showPay = payScope !== "NONE";
  const employeeWhere: Prisma.EmployeeWhereInput = {
    AND: [
      { companyId: session.companyId },
      await scopedEmployeeWhere(session, viewScope === "NONE" ? proposeScope : viewScope),
      ...(q ? [{ OR: [{ firstName: { contains: q, mode: "insensitive" as const } }, { lastName: { contains: q, mode: "insensitive" as const } }, { employeeCode: { contains: q, mode: "insensitive" as const } }] }] : []),
    ],
  };
  const rows = await db.salaryIncrement.findMany({
    where: {
      companyId: session.companyId, employee: employeeWhere,
      ...(status ? { status: status as PayrollChangeStatus } : {}),
      ...(showPay && viewScope !== "NONE" ? {} : { requestedById: session.sub }),
    },
    include: { employee: { select: { id: true, employeeCode: true, firstName: true, lastName: true, designation: { select: { title: true } } } } },
    orderBy: [{ createdAt: "desc" }],
    take: 300,
  });
  const ids = (list: (string | null)[]) => [...new Set(list.filter((id): id is string => !!id))];
  const [structures, designations, approvals] = await Promise.all([
    db.salaryStructure.findMany({ where: { companyId: session.companyId }, select: { id: true, name: true, isActive: true }, orderBy: { name: "asc" } }),
    db.designation.findMany({ where: { companyId: session.companyId }, select: { id: true, title: true }, orderBy: { title: "asc" } }),
    db.approvalRequest.findMany({ where: { companyId: session.companyId, id: { in: ids(rows.map((r) => r.approvalRequestId)) } }, select: { id: true, status: true, currentLevel: true } }),
  ]);
  const structureName = new Map(structures.map((s) => [s.id, s.name]));
  const designationName = new Map(designations.map((d) => [d.id, d.title]));
  const num = (value: Prisma.Decimal | null) => (value == null ? null : Number(value.toString()));

  const increments = rows.map((row) => {
    const own = row.requestedById === session.sub;
    return {
      id: row.id, kind: row.kind, kindLabel: KIND_LABELS[row.kind], status: row.status, effectiveFrom: row.effectiveFrom, createdAt: row.createdAt, appliedAt: row.appliedAt,
      employee: { id: row.employee.id, employeeCode: row.employee.employeeCode, name: `${row.employee.firstName} ${row.employee.lastName}`.trim(), designation: row.employee.designation?.title ?? null },
      oldBasic: showPay ? num(row.oldBasic) : null,
      newBasic: showPay ? num(row.newBasic) : null,
      percent: showPay ? num(row.percent) : null,
      newStructure: row.newStructureId ? structureName.get(row.newStructureId) ?? null : null,
      oldStructure: showPay && row.oldStructureId ? structureName.get(row.oldStructureId) ?? null : null,
      newDesignation: row.newDesignationId ? designationName.get(row.newDesignationId) ?? null : null,
      reason: showPay || own ? row.reason : null,
      sourceRef: row.sourceRef,
      mine: own,
      approval: approvals.find((a) => a.id === row.approvalRequestId) ?? null,
      canCancel: row.status === "PENDING" && (own || session.role === "ADMIN"),
      canWithdraw: row.status === "APPROVED" && manageScope !== "NONE",
    };
  });

  // Proposal form: employees the viewer may propose for (never themself).
  const candidates = proposeScope === "NONE" ? [] : await db.employee.findMany({
    where: { AND: [{ companyId: session.companyId, status: { not: "EXITED" }, dateOfLeaving: null }, await scopedEmployeeWhere(session, proposeScope), ...(session.employeeId ? [{ id: { not: session.employeeId } }] : [])] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, baseSalary: true, designationId: true, salary: { select: { basicAmount: true, structureId: true } } },
    orderBy: { employeeCode: "asc" },
    take: 2000,
  });
  const employees = candidates.map((e) => ({
    id: e.id, employeeCode: e.employeeCode, name: `${e.firstName} ${e.lastName}`.trim(), designationId: e.designationId,
    structureId: showPay ? e.salary?.structureId ?? null : null,
    basic: showPay ? Number((e.salary?.basicAmount ?? e.baseSalary).toString()) : null,
  }));
  return Response.json({
    increments, employees,
    structures: structures.filter((s) => s.isActive).map(({ id, name }) => ({ id, name })),
    designations, kinds: INCREMENT_KINDS.map((value) => ({ value, label: KIND_LABELS[value] })),
    viewer: { canPropose: proposeScope !== "NONE", showPay, canManage: manageScope !== "NONE", role: session.role },
  });
});

const proposeSchema = z.object({
  employeeId: z.string().min(1).max(64),
  kind: z.enum(INCREMENT_KINDS).default("INCREMENT"),
  effectiveFrom: dateOnlySchema,
  newBasic: z.number().finite().positive("New basic must be more than zero").max(100_000_000).nullable().optional(),
  percent: z.number().finite().gt(-100, "Percent must be more than -100").max(1000, "Percent can be at most 1000").nullable().optional(),
  newStructureId: z.string().min(1).max(64).nullable().optional(),
  newDesignationId: z.string().min(1).max(64).nullable().optional(),
  reason: z.string().trim().min(10, "Reason must be at least 10 characters").max(1000),
  sourceRef: z.string().trim().max(120).nullable().optional(),
});

export const POST = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await permissionScope(session, "payroll.increments.propose");
  if (scope === "NONE") return jsonError("You do not have permission for this action", 403);
  const parsed = proposeSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the increment details"));
  const d = parsed.data;
  if (d.newBasic != null && d.percent != null) return jsonError("Give either the new basic or the percent, not both");
  if (d.newBasic == null && d.percent == null) return jsonError("Enter the new basic or the increase percent");
  const visible = await db.employee.findFirst({ where: { AND: [{ id: d.employeeId, companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] }, select: { id: true } });
  if (!visible) return jsonError("Employee not found", 404);
  const increment = await db.$transaction((tx) => proposeIncrement(tx, session, {
    employeeId: visible.id, kind: d.kind, effectiveFrom: parseDateOnly(d.effectiveFrom)!, newBasic: d.newBasic ?? null, percent: d.percent ?? null,
    newStructureId: d.newStructureId ?? null, newDesignationId: d.newDesignationId ?? null, reason: d.reason, sourceRef: d.sourceRef ?? null,
  }));
  const payScope = await permissionScope(session, "employees.pay.view");
  return Response.json({
    increment: { id: increment.id, status: increment.status, kind: increment.kind, effectiveFrom: increment.effectiveFrom, approvalRequestId: increment.approvalRequestId,
      ...(payScope !== "NONE" ? { oldBasic: Number(increment.oldBasic.toString()), newBasic: Number(increment.newBasic.toString()), percent: increment.percent == null ? null : Number(increment.percent.toString()) } : {}) },
  }, { status: 201 });
});
