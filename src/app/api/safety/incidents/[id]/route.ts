import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getCompanySettings } from "@/lib/attendance";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee } from "@/lib/notify";
import { requirePermission } from "@/lib/permissions";
import {
  SAFETY_ENTITY, SAFETY_LINK, closeError, employeesInScope, incidentFieldError, managesIncident, nextStatus, patchSchema, safetyAccess,
  selectablePlants,
} from "@/lib/safety";
import { incidentDetail, loadIncident } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

/** The incident as the viewer may see it (404 when they may not), with its history for those who manage it. */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const detail = await incidentDetail(session, await safetyAccess(session), id);
  if (!detail) return jsonError("Incident not found", 404);
  return Response.json(detail);
});

const AUDIT_ACTION = {
  investigate: "SAFETY_INCIDENT_INVESTIGATE",
  update: "SAFETY_INCIDENT_UPDATE",
  close: "SAFETY_INCIDENT_CLOSE",
  reopen: "SAFETY_INCIDENT_REOPEN",
  "mark-reported": "SAFETY_INCIDENT_AUTHORITY_REPORTED",
} as const;

const dayOf = (date: Date | null | undefined) => (date ? date.toISOString().slice(0, 10) : null);
const same = (a: unknown, b: unknown) => (a instanceof Date || b instanceof Date ? (a instanceof Date ? a.getTime() : a) === (b instanceof Date ? b.getTime() : b) : (a ?? null) === (b ?? null));

/**
 * Incident steps, for safety.incidents.manage covering the incident's plant:
 *   investigate    OPEN/INVESTIGATING -> INVESTIGATING; root cause, action owner, due date
 *   update         edit fields while not closed
 *   close          needs root cause and corrective action; stamps closedAt / closedById
 *   reopen         CLOSED -> INVESTIGATING, with a reason
 *   mark-reported  reportable incidents only: date and reference given to the authority
 * Every change is audited; a newly assigned action owner is notified.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const { id } = await ctx.params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the incident details"));
  const d = parsed.data;
  const access = await safetyAccess(session);
  const row = await loadIncident(access, id);
  if (!row) return jsonError("Incident not found", 404);
  await requirePermission(session, "safety.incidents.manage", "PLANT");
  if (!managesIncident(access, row.locationId)) return jsonError("You do not have permission for this action", 403);
  const status = nextStatus(d.action, row.status);

  const data: Prisma.SafetyIncidentUncheckedUpdateInput = { status };
  switch (d.action) {
    case "investigate":
      Object.assign(data, { rootCause: d.rootCause, correctiveAction: d.correctiveAction, actionOwnerId: d.actionOwnerId, actionDueOn: d.actionDueOn });
      break;
    case "update": {
      const { action: _action, ...fields } = d;
      void _action;
      Object.assign(data, fields);
      break;
    }
    case "close":
      Object.assign(data, { rootCause: d.rootCause, correctiveAction: d.correctiveAction, lostDays: d.lostDays, closedAt: new Date(), closedById: session.sub });
      break;
    case "reopen":
      Object.assign(data, { closedAt: null, closedById: null });
      break;
    case "mark-reported":
      if (!row.reportable) return jsonError("Mark the incident as reportable before recording the authority report", 409);
      Object.assign(data, { authorityReportedOn: d.authorityReportedOn, authorityRef: d.authorityRef });
      break;
  }
  for (const key of Object.keys(data) as (keyof typeof data)[]) if (data[key] === undefined) delete data[key];
  // Blank text clears the field.
  for (const key of ["area", "injuryNature", "bodyPart", "rootCause", "correctiveAction", "locationId", "injuredEmployeeId", "actionOwnerId"] as const) {
    if (data[key] === "") data[key] = null;
  }

  const merged = { ...row, ...data } as typeof row & Record<string, unknown>;
  if (data.locationId !== undefined && data.locationId !== row.locationId) {
    if (data.locationId !== null && !(await selectablePlants(session)).some((plant) => plant.id === data.locationId)) return jsonError("Plant not found", 404);
    if (!managesIncident(access, data.locationId as string | null)) return jsonError("You cannot move the incident outside the plants you manage", 403);
  }
  if (data.injuredEmployeeId && data.injuredEmployeeId !== row.injuredEmployeeId) {
    if (!(await employeesInScope(session, access.peopleScope, { id: data.injuredEmployeeId as string, take: 1 })).length) return jsonError("Injured employee not found", 404);
  }
  const ownerChanged = data.actionOwnerId !== undefined && data.actionOwnerId !== row.actionOwnerId;
  if (ownerChanged && data.actionOwnerId) {
    if (!(await employeesInScope(session, access.manageScope, { id: data.actionOwnerId as string, take: 1 })).length) return jsonError("Action owner not found", 404);
  }
  const fieldError = incidentFieldError({
    type: merged.type, occurredAt: merged.occurredAt, reportedAt: row.reportedAt, injuredEmployeeId: merged.injuredEmployeeId, injuryNature: merged.injuryNature,
    bodyPart: merged.bodyPart, lostDays: merged.lostDays, actionDueOn: merged.actionDueOn, authorityReportedOn: merged.authorityReportedOn,
  }, new Date(), (await getCompanySettings(session.companyId)).timezone);
  if (fieldError) return jsonError(fieldError);
  if (d.action === "close") {
    const error = closeError({ rootCause: merged.rootCause, correctiveAction: merged.correctiveAction });
    if (error) return jsonError(error);
  }

  const changed = Object.keys(data).filter((key) => !["status", "closedAt", "closedById"].includes(key) && !same((data as Record<string, unknown>)[key], (row as Record<string, unknown>)[key]));
  const conflict = await db.$transaction(async (tx) => {
    // Guard against a concurrent step: the row must still be in the status we validated against.
    const { count } = await tx.safetyIncident.updateMany({ where: { id: row.id, companyId: session.companyId, status: row.status }, data: data as Prisma.SafetyIncidentUncheckedUpdateManyInput });
    if (!count) return true;
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: AUDIT_ACTION[d.action], entity: SAFETY_ENTITY, entityId: row.id,
      meta: {
        incidentNo: row.incidentNo, from: row.status, to: status, fields: changed,
        ...("note" in d && d.note ? { note: d.note } : {}), ...("reason" in d ? { reason: d.reason } : {}),
        ...(d.action === "mark-reported" ? { authorityReportedOn: dayOf(d.authorityReportedOn), authorityRef: d.authorityRef } : {}),
      },
    }, tx);
    const link = `${SAFETY_LINK}?id=${row.id}`;
    const label = row.incidentNo ?? "a safety incident";
    const ownerId = (merged.actionOwnerId as string | null) ?? null;
    if (ownerChanged && ownerId && ownerId !== session.employeeId) {
      const due = dayOf(merged.actionDueOn as Date | null);
      await notifyEmployee(tx, session.companyId, ownerId, { type: "TASK", title: `Safety action assigned: ${label}`, body: due ? `Corrective action due by ${due}` : "Corrective action assigned to you", link });
    } else if (ownerId && ownerId !== session.employeeId && !ownerChanged && data.actionDueOn !== undefined && dayOf(data.actionDueOn as Date | null) !== dayOf(row.actionDueOn)) {
      const due = dayOf(merged.actionDueOn as Date | null);
      await notifyEmployee(tx, session.companyId, ownerId, { type: "TASK", title: `Safety action due date changed: ${label}`, body: due ? `Now due by ${due}` : "The due date was removed", link });
    }
    if ((d.action === "close" || d.action === "reopen") && row.employeeId && row.employeeId !== session.employeeId) {
      await notifyEmployee(tx, session.companyId, row.employeeId, { type: "INFO", title: `Safety incident ${label} ${d.action === "close" ? "closed" : "reopened"}`, link });
    }
    return false;
  });
  if (conflict) return jsonError("This incident changed while you were editing; reload and try again", 409);
  return Response.json(await incidentDetail(session, await safetyAccess(session), row.id));
});
