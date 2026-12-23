import { z } from "zod";
import type { RequisitionStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { OPEN_STAGES } from "@/lib/lifecycle";
import { REASONS, REASON_LABELS, allowedPlants, requisitionWhere } from "@/lib/recruitment";
import { raiseRequisition } from "@/lib/handlers/requisition";
import { dateOnly, money, optionalId, orgNames, plantOptions, recruitmentSession, serializeRequisitions } from "../_lib";

/**
 * Manpower requisitions.
 *
 * GET  – requisitions the viewer may see (src/lib/recruitment.ts requisitionWhere)
 *        plus the form's pick-lists. Budgets are shown to recruitment.manage
 *        and to the person who raised the requisition.
 * POST – raise (recruitment.requisition.raise); `submit` (default true) sends
 *        it straight for RECRUITMENT_REQUISITION approval.
 */

const STATUSES = ["DRAFT", "PENDING", "APPROVED", "REJECTED", "CANCELLED", "FILLED", "CLOSED"] as const satisfies readonly RequisitionStatus[];

export const GET = handle(async (req) => {
  const { session, viewer } = await recruitmentSession();
  const url = new URL(req.url);
  const status = url.searchParams.get("status") || "";
  if (status && !(STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${STATUSES.join(", ")}`);
  const q = url.searchParams.get("q")?.trim().slice(0, 80) || "";
  const rows = await db.jobRequisition.findMany({
    where: { AND: [requisitionWhere(viewer), status ? { status: status as RequisitionStatus } : {}, q ? { title: { contains: q, mode: "insensitive" } } : {}] },
    include: { openings: { select: { id: true, isOpen: true, openings: true } } },
    orderBy: [{ createdAt: "desc" }],
    take: 300,
  });
  const requisitions = await serializeRequisitions(viewer, rows);

  // Form pick-lists for raisers.
  const raise = viewer.raise;
  const org = await orgNames(session.companyId);
  const plants = raise === "NONE" ? null : await allowedPlants(session, raise);
  const replaceable = raise === "NONE" ? [] : await db.employee.findMany({
    where: { AND: [
      { companyId: session.companyId },
      await scopedEmployeeWhere(session, raise),
      { OR: [{ status: "EXITED", dateOfLeaving: { gte: new Date(Date.now() - 400 * 86400000) } }, { status: { not: "EXITED" }, dateOfLeaving: { not: null } }, { separations: { some: { stage: { in: OPEN_STAGES } } } }] },
    ] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, status: true, departmentId: true, designationId: true, locationId: true },
    orderBy: { employeeCode: "asc" },
    take: 500,
  });
  return Response.json({
    requisitions,
    options: {
      reasons: REASONS.map((value) => ({ value, label: REASON_LABELS[value] })),
      departments: org.departments, designations: org.designations,
      plants: raise === "NONE" ? [] : plantOptions(viewer, org.locations, plants),
      replaceable: replaceable.map((e) => ({ id: e.id, employeeCode: e.employeeCode, name: `${e.firstName} ${e.lastName}`.trim(), exited: e.status === "EXITED", departmentId: e.departmentId, designationId: e.designationId, locationId: e.locationId })),
    },
    viewer: { canRaise: raise !== "NONE", canManage: viewer.canManage, showPay: viewer.showPay, wide: viewer.wide, plantLimited: !!plants, role: session.role,
      canView: viewer.view !== "NONE" || viewer.canManage, canSeeOffers: viewer.canSeeOffers, canInterview: viewer.interview !== "NONE" },
  });
});

const raiseSchema = z.object({
  title: z.string().trim().min(3, "Title must be at least 3 characters").max(120),
  departmentId: optionalId, designationId: optionalId, locationId: optionalId,
  employmentType: z.enum(["PERMANENT", "CONTRACT", "INTERN", "TRAINEE"]).default("PERMANENT"),
  headcount: z.number().int().min(1, "Headcount must be at least 1").max(500),
  reason: z.enum(REASONS, { message: "Choose the reason for this requisition" }),
  reasonNote: z.string().trim().min(10, "Explain the reason in at least 10 characters").max(1000),
  replacesEmployeeId: optionalId,
  budgetMonthlyMin: money.nullable().optional(), budgetMonthlyMax: money.nullable().optional(),
  neededBy: dateOnly.nullable().optional(),
  submit: z.boolean().default(true),
});

export const POST = handle(async (req) => {
  const { session } = await recruitmentSession();
  const scope = await requirePermission(session, "recruitment.requisition.raise");
  const parsed = raiseSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the requisition details"));
  const d = parsed.data;
  const requisition = await db.$transaction((tx) => raiseRequisition(tx, session, scope, {
    ...d, replacesEmployeeId: d.replacesEmployeeId, budgetMonthlyMin: d.budgetMonthlyMin ?? null, budgetMonthlyMax: d.budgetMonthlyMax ?? null, neededBy: d.neededBy ?? null,
  }));
  return Response.json({ requisition: { id: requisition.id, status: requisition.status, approvalRequestId: requisition.approvalRequestId } }, { status: 201 });
});

