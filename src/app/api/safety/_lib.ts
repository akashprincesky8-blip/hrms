/**
 * Shared by the safety routes (not a route file): one incident as the viewer
 * may see it. Access rules live in src/lib/safety.ts.
 */
import { db } from "@/lib/db";
import { approvalPeople, companyToday } from "@/lib/approvals";
import { incidentInclude, presentIncidents, SAFETY_ENTITY, type SafetyAccess, type SafetySession } from "@/lib/safety";

/** The incident if the session may open it (company and visibility checked), else null. */
export function loadIncident(access: SafetyAccess, id: string) {
  return db.safetyIncident.findFirst({ where: { AND: [access.where, { id }] }, include: incidentInclude });
}

/** Detail payload: the incident, plus its change history for those who manage it. */
export async function incidentDetail(session: SafetySession, access: SafetyAccess, id: string) {
  const row = await loadIncident(access, id);
  if (!row) return null;
  const today = await companyToday(db, session.companyId);
  const [incident] = await presentIncidents(session, access, [row], today);
  let history: { action: string; at: Date; by: string | null; note: string | null }[] = [];
  if (incident.canManage) {
    const logs = await db.auditLog.findMany({ where: { companyId: session.companyId, entity: SAFETY_ENTITY, entityId: row.id }, orderBy: { createdAt: "asc" }, take: 200 });
    const people = await approvalPeople(session.companyId, logs.map((log) => log.userId));
    history = logs.map((log) => {
      const meta = (log.metaJson ?? {}) as { note?: unknown; reason?: unknown };
      const note = typeof meta.reason === "string" ? meta.reason : typeof meta.note === "string" ? meta.note : null;
      return { action: log.action, at: log.createdAt, by: log.userId ? people[log.userId]?.name ?? null : null, note };
    });
  }
  return { incident, history };
}
