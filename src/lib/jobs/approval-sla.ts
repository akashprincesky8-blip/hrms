import { registerJob, type JobDb } from "../scheduler";
import { writeAudit } from "../audit";
import { notifyUsers } from "../notify";
import { DELEGATE_ROLES, approvalModuleLabel, readSteps, stepAt } from "../approvals";
import { dateOnlyInTimeZone, isValidTimeZone } from "../utils";

/**
 * Approval SLA reminders and escalations (per company).
 *
 * A PENDING request whose current level has an SLA gets `dueAt` when the
 * level starts (src/lib/approvals.ts: level start + step.slaHours). Then:
 *
 *  1. Reminder, once per level: after `dueAt`, the current level's approvers
 *     (and anyone they delegated to today) are notified; `remindedAt` is set.
 *  2. Escalation, once per level: after `dueAt + slaHours` (the step's own SLA
 *     is reused as the escalation margin, so a 24-hour step escalates 48 hours
 *     after the level started; there is no separate company setting for it),
 *     the company's active ADMIN users are notified; `escalatedAt` is set.
 *     The requester and the subject employee's own login are never notified
 *     as an escalation target.
 *
 * Escalation is notification only: the request is never reassigned,
 * approved or rejected, and its chain is not touched. Both flags are claimed
 * with a conditional update (same level, same dueAt, flag still null), so
 * overlapping runs cannot notify twice; decideApproval clears both when the
 * request moves to its next level, which starts a fresh SLA.
 */

const LIMIT = 500;
const HOUR = 3_600_000;

const clip = (text: string, max = 120) => (text.length > max ? `${text.slice(0, max - 3)}...` : text);
const link = (id: string) => `/approvals?id=${encodeURIComponent(id)}`;

type Delegation = { fromUserId: string; toUserId: string; module: string | null };

/** Active delegations on `day` from any of the users (all modules), with active approver-role delegates only: one query for the whole run. */
async function delegationsOf(db: JobDb, companyId: string, fromUserIds: string[], day: Date): Promise<Delegation[]> {
  if (!fromUserIds.length) return [];
  const rows = await db.approvalDelegation.findMany({
    where: { companyId, fromUserId: { in: fromUserIds }, startsOn: { lte: day }, endsOn: { gte: day } },
    select: { fromUserId: true, toUserId: true, module: true },
  });
  if (!rows.length) return [];
  const active = new Set((await db.user.findMany({ where: { companyId, isActive: true, role: { in: [...DELEGATE_ROLES] }, id: { in: [...new Set(rows.map((r) => r.toUserId))] } }, select: { id: true } })).map((u) => u.id));
  return rows.filter((r) => active.has(r.toUserId));
}

export interface ApprovalSlaResult { overdue: number; reminded: number; escalated: number; notifications: number; [key: string]: number }

const requestSelect = { id: true, companyId: true, module: true, title: true, currentLevel: true, dueAt: true, remindedAt: true, escalatedAt: true, stepsJson: true, requesterUserId: true, subjectEmployeeId: true } as const;

/**
 * Reminders and escalations are read by two separate queries, so a backlog of
 * already-reminded requests waiting for their escalation time can never
 * crowd new reminders out of the batch (and the other way round). Lookups
 * (subjects' logins, delegations, administrators) are loaded once per run.
 */
export async function runApprovalSla(db: JobDb, companyId: string, now: Date): Promise<ApprovalSlaResult> {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
  const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
  const today = dateOnlyInTimeZone(now, zone);

  const toRemind = await db.approvalRequest.findMany({
    where: { companyId, status: "PENDING", dueAt: { lte: now }, remindedAt: null },
    select: requestSelect, orderBy: { dueAt: "asc" }, take: LIMIT,
  });
  // Escalation is due at dueAt + the current step's own SLA; only steps with an SLA escalate.
  const escalationIds = await db.$queryRaw<{ id: string }[]>`
    SELECT r.id FROM "ApprovalRequest" r
    CROSS JOIN LATERAL jsonb_array_elements(r."stepsJson") s
    WHERE r."companyId" = ${companyId} AND r.status = 'PENDING' AND r."escalatedAt" IS NULL AND r."dueAt" IS NOT NULL
      AND (s->>'level')::int = r."currentLevel" AND COALESCE((s->>'skipped')::boolean, false) = false
      AND COALESCE((s->>'slaHours')::numeric, 0) > 0
      AND r."dueAt" + make_interval(hours => (s->>'slaHours')::int) <= (to_timestamp(${now.getTime()}::float8 / 1000) AT TIME ZONE 'UTC')
    ORDER BY r."dueAt" ASC
    LIMIT ${LIMIT}`;
  const toEscalate = escalationIds.length
    ? await db.approvalRequest.findMany({ where: { id: { in: escalationIds.map((r) => r.id) }, companyId, status: "PENDING", escalatedAt: null }, select: requestSelect, orderBy: { dueAt: "asc" } })
    : [];
  const overdue = new Set([...toRemind, ...toEscalate].map((r) => r.id));
  const result: ApprovalSlaResult = { overdue: overdue.size, reminded: 0, escalated: 0, notifications: 0 };
  if (!overdue.size) return result;

  const all = [...toRemind, ...toEscalate];
  const subjectIds = [...new Set(all.map((r) => r.subjectEmployeeId).filter((id): id is string => !!id))];
  const subjectUser = new Map(subjectIds.length
    ? (await db.employee.findMany({ where: { id: { in: subjectIds }, companyId }, select: { id: true, userId: true } })).map((e) => [e.id, e.userId])
    : []);
  const excludedFor = (request: (typeof all)[number]) => new Set([request.requesterUserId, request.subjectEmployeeId ? subjectUser.get(request.subjectEmployeeId) ?? null : null].filter((id): id is string => !!id));
  // Only the level the row was read at, with the same deadline: a decision in between wins.
  const sameLevel = (request: (typeof all)[number]) => ({ id: request.id, companyId, status: "PENDING" as const, currentLevel: request.currentLevel, dueAt: request.dueAt! });
  const label = (request: (typeof all)[number]) => `${approvalModuleLabel(request.module)} - level ${request.currentLevel}`;

  const reminderSteps = toRemind.map((request) => ({ request, step: stepAt(readSteps(request.stepsJson), request.currentLevel) }));
  const delegations = await delegationsOf(db, companyId, [...new Set(reminderSteps.flatMap(({ step }) => step?.userIds ?? []))], today);
  for (const { request, step } of reminderSteps) {
    if (!step || !request.dueAt) continue;
    const excluded = excludedFor(request);
    const delegates = delegations.filter((d) => step.userIds.includes(d.fromUserId) && (d.module == null || d.module === request.module)).map((d) => d.toUserId);
    const approvers = [...new Set([...step.userIds, ...delegates])].filter((id) => !excluded.has(id) && !step.excludedUserIds?.includes(id));
    await db.$transaction(async (tx) => {
      const claimed = await tx.approvalRequest.updateMany({ where: { ...sameLevel(request), remindedAt: null }, data: { remindedAt: now } });
      if (!claimed.count) return;
      const sent = await notifyUsers(tx, approvers, { type: "APPROVAL", title: clip(`Approval overdue: ${request.title}`), body: `${label(request)} is past its deadline and waiting for your decision.`, link: link(request.id) });
      await writeAudit({ companyId, action: "APPROVAL_SLA_REMINDER", entity: "ApprovalRequest", entityId: request.id, meta: { module: request.module, level: request.currentLevel, dueAt: request.dueAt!.toISOString(), notified: sent } }, tx);
      result.reminded++;
      result.notifications += sent;
    });
  }

  const admins = toEscalate.length
    ? (await db.user.findMany({ where: { companyId, isActive: true, role: "ADMIN" }, select: { id: true }, orderBy: { createdAt: "asc" } })).map((u) => u.id)
    : [];
  for (const request of toEscalate) {
    const step = stepAt(readSteps(request.stepsJson), request.currentLevel);
    if (!step || !request.dueAt) continue;
    const margin = (step.slaHours ?? 0) * HOUR;
    if (!(margin > 0) || now.getTime() < request.dueAt.getTime() + margin) continue;
    const excluded = excludedFor(request);
    const targets = admins.filter((id) => !excluded.has(id));
    const hours = Math.floor((now.getTime() - request.dueAt.getTime()) / HOUR);
    await db.$transaction(async (tx) => {
      const claimed = await tx.approvalRequest.updateMany({ where: { ...sameLevel(request), escalatedAt: null }, data: { escalatedAt: now } });
      if (!claimed.count) return;
      const sent = await notifyUsers(tx, targets, { type: "APPROVAL", title: clip(`Escalated: ${request.title}`), body: `${label(request)} is ${hours} hours past its deadline. Follow up with the approvers; nothing was reassigned.`, link: link(request.id) });
      await writeAudit({ companyId, action: "APPROVAL_SLA_ESCALATED", entity: "ApprovalRequest", entityId: request.id, meta: { module: request.module, level: request.currentLevel, dueAt: request.dueAt!.toISOString(), notified: sent } }, tx);
      result.escalated++;
      result.notifications += sent;
    });
  }
  return result;
}

export default registerJob({
  name: "approval-sla",
  label: "Approval SLA reminders and escalations",
  perCompany: true,
  timeoutMinutes: 15,
  run: ({ db, companyId, now }) => runApprovalSla(db, companyId!, now),
});
