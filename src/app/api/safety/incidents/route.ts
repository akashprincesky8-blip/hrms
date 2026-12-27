import type { IncidentSeverity, IncidentType, Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { getCompanySettings } from "@/lib/attendance";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { companyToday } from "@/lib/approvals";
import { writeAudit } from "@/lib/audit";
import { notifyUsers } from "@/lib/notify";
import { requirePermission } from "@/lib/permissions";
import { paginationMeta, parsePagination } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import {
  INCIDENT_SEVERITIES, INCIDENT_STATUSES, INCIDENT_TYPES, SAFETY_ENTITY, SAFETY_LINK, SEVERITY_LABELS, STATUS_LABELS, TYPE_LABELS,
  allocateIncidentNo, employeesInScope, incidentFieldError, incidentInclude, incidentWatchers, isIncidentStatus, periodWhere,
  presentIncidents, reportSchema, safetyAccess, selectablePlants,
} from "@/lib/safety";

const oneOf = <T extends string>(list: readonly T[], value: string): value is T => (list as readonly string[]).includes(value);

/**
 * Incidents the viewer may open, newest first. Filters: status, severity,
 * type, locationId, from/to (YYYY-MM-DD, on the date it happened), q
 * (incident no. or area), page/pageSize.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const access = await safetyAccess(session);
  if (access.viewScope === "NONE" && access.manageScope === "NONE" && access.reportScope === "NONE") {
    await requirePermission(session, "safety.incidents.view", "OWN");
  }
  const url = new URL(req.url);
  const pagination = parsePagination(url, { defaultPageSize: 25, maxPageSize: 100 });
  if (!pagination) return jsonError("page and pageSize must be positive integers (pageSize up to 100)");
  const p = (key: string) => url.searchParams.get(key)?.trim() || "";
  const [status, severity, type, locationId, fromRaw, toRaw, q] = ["status", "severity", "type", "locationId", "from", "to", "q"].map(p);
  if (status && !isIncidentStatus(status)) return jsonError(`status must be one of ${INCIDENT_STATUSES.join(", ")}`);
  if (severity && !oneOf(INCIDENT_SEVERITIES, severity)) return jsonError(`severity must be one of ${INCIDENT_SEVERITIES.join(", ")}`);
  if (type && !oneOf(INCIDENT_TYPES, type)) return jsonError(`type must be one of ${INCIDENT_TYPES.join(", ")}`);
  const from = fromRaw ? parseDateOnly(fromRaw) : null;
  const to = toRaw ? parseDateOnly(toRaw) : null;
  if ((fromRaw && !from) || (toRaw && !to)) return jsonError("from and to must be dates (YYYY-MM-DD)");
  if (from && to && from > to) return jsonError("from must not be after to");

  const filters: Prisma.SafetyIncidentWhereInput[] = [
    access.where,
    status ? { status } : {},
    severity ? { severity: severity as IncidentSeverity } : {},
    type ? { type: type as IncidentType } : {},
    locationId ? { locationId } : {},
    periodWhere(from, to),
    q ? { OR: [{ incidentNo: { contains: q } }, { area: { contains: q } }] } : {},
  ];
  const where = { AND: filters };
  const [total, rows, plants, today] = await Promise.all([
    db.safetyIncident.count({ where }),
    db.safetyIncident.findMany({ where, include: incidentInclude, orderBy: [{ reportedAt: "desc" }, { id: "desc" }], skip: pagination.skip, take: pagination.take }),
    selectablePlants(session),
    companyToday(db, session.companyId),
  ]);
  return Response.json({
    incidents: await presentIncidents(session, access, rows, today),
    pagination: paginationMeta(total, pagination.page, pagination.pageSize),
    plants,
    types: INCIDENT_TYPES.map((value) => ({ value, label: TYPE_LABELS[value] })),
    severities: INCIDENT_SEVERITIES.map((value) => ({ value, label: SEVERITY_LABELS[value] })),
    statuses: INCIDENT_STATUSES.map((value) => ({ value, label: STATUS_LABELS[value] })),
    viewer: {
      employeeId: session.employeeId ?? null,
      canReport: access.reportScope !== "NONE",
      canManage: access.manageScope !== "NONE",
      viewScope: access.viewScope, manageScope: access.manageScope,
      canNameInjured: access.peopleScope !== "NONE" && access.peopleScope !== "OWN",
    },
  });
});

/**
 * Report an incident (safety.incidents.report). The reporter is the
 * session's own employee record. The plant defaults to the reporter's; an
 * injured person may be named only within the viewer's employee scope
 * (an employee may name themself).
 */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "safety.incidents.report", "OWN");
  const parsed = reportSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the incident details"));
  const d = parsed.data;
  const access = await safetyAccess(session);

  const plants = await selectablePlants(session);
  let locationId = d.locationId;
  if (locationId) {
    if (!plants.some((plant) => plant.id === locationId)) return jsonError("Plant not found", 404);
  } else if (session.employeeId) {
    const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
    locationId = own?.locationId && plants.some((plant) => plant.id === own.locationId) ? own.locationId : null;
  }
  if (d.injuredEmployeeId) {
    const scope = access.peopleScope === "NONE" ? "OWN" : access.peopleScope;
    if (!(await employeesInScope(session, scope, { id: d.injuredEmployeeId, take: 1 })).length) return jsonError("Injured employee not found", 404);
  }
  const now = new Date();
  const fieldError = incidentFieldError({ ...d, occurredAt: d.occurredAt ?? null, lostDays: d.lostDays ?? null, reportedAt: now, actionDueOn: null }, now, (await getCompanySettings(session.companyId)).timezone);
  if (fieldError) return jsonError(fieldError);

  const incident = await db.$transaction(async (tx) => {
    const today = await companyToday(tx, session.companyId);
    const incidentNo = await allocateIncidentNo(tx, session.companyId, today);
    const created = await tx.safetyIncident.create({
      data: {
        companyId: session.companyId, incidentNo, locationId, employeeId: session.employeeId ?? null, createdById: session.sub,
        type: d.type, severity: d.severity, description: d.description, occurredAt: d.occurredAt ?? null, reportedAt: now, area: d.area,
        injuredEmployeeId: d.injuredEmployeeId, injuryNature: d.injuryNature, bodyPart: d.bodyPart, lostDays: d.lostDays ?? null,
      },
      include: { location: { select: { name: true } } },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SAFETY_INCIDENT_REPORTED", entity: SAFETY_ENTITY, entityId: created.id, meta: { incidentNo, type: d.type, severity: d.severity, locationId } }, tx);
    const watchers = await incidentWatchers(tx, session.companyId, session.employeeId ?? null, locationId, session.sub);
    await notifyUsers(tx, watchers, {
      type: "INFO", title: `Safety incident ${incidentNo} reported`, link: `${SAFETY_LINK}?id=${created.id}`,
      body: `${TYPE_LABELS[d.type]}, ${SEVERITY_LABELS[d.severity].toLowerCase()} severity${created.location ? ` at ${created.location.name}` : ""}`.slice(0, 200),
    });
    return created;
  });
  return Response.json({ incident: { id: incident.id, incidentNo: incident.incidentNo, status: incident.status } }, { status: 201 });
});
