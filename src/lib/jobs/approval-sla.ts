import { registerJob, type JobDb } from "../scheduler";
import { writeAudit } from "../audit";
import { notifyUsers } from "../notify";
import { approvalModuleLabel, readSteps, stepAt } from "../approvals";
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

/** Users who receive another user's approvals on `day` for a module (active delegations). */
async function delegates(db: JobDb, companyId: string, module: string, fromUserIds: string[], day: Date): Promise<string[]> {
  if (!fromUserIds.length) return [];
  const rows = await db.approvalDelegation.findMany({
    where: { companyId, fromUserId: { in: fromUserIds }, startsOn: { lte: day }, endsOn: { gte: day }, OR: [{ module: null }, { module }] },
    select: { toUserId: true },
  });
  if (!rows.length) return [];
  const active = await db.user.findMany({ where: { companyId, isActive: true, role: { not: "CONTRACTOR" }, id: { in: rows.map((r) => r.toUserId) } }, select: { id: true } });
  return active.map((u) => u.id);
}

export interface ApprovalSlaResult { overdue: number; reminded: number; escalated: number; notifications: number; [key: string]: number }

export async function runApprovalSla(db: JobDb, companyId: string, now: Date): Promise<ApprovalSlaResult> {
  const company = await db.company.findUnique({ where: { id: companyId }, select: { timezone: true } });
  const zone = company?.timezone && isValidTimeZone(company.timezone) ? company.timezone : "Asia/Kolkata";
  const today = dateOnlyInTimeZone(now, zone);

  const overdue = await db.approvalRequest.findMany({
    where: { companyId, status: "PENDING", dueAt: { lte: now }, OR: [{ remindedAt: null }, { escalatedAt: null }] },
    select: { id: true, companyId: true, module: true, title: true, currentLevel: true, dueAt: true, remindedAt: true, escalatedAt: true, stepsJson: true, requesterUserId: true, subjectEmployeeId: true },
    orderBy: { dueAt: "asc" },
    take: LIMIT,
  });
  const result: ApprovalSlaResult = { overdue: overdue.length, reminded: 0, escalated: 0, notifications: 0 };
  if (!overdue.length) return result;

  let admins: string[] | null = null;
  for (const request of overdue) {
    const step = stepAt(readSteps(request.stepsJson), request.currentLevel);
    if (!step || !request.dueAt) continue;
    const label = `${approvalModuleLabel(request.module)} - level ${request.currentLevel}`;
    const subjectUserId = request.subjectEmployeeId
      ? (await db.employee.findFirst({ where: { id: request.subjectEmployeeId, companyId }, select: { userId: true } }))?.userId ?? null
      : null;
    const excluded = new Set([request.requesterUserId, subjectUserId].filter((id): id is string => !!id));
    // Only the level the row was read at, with the same deadline: a decision in between wins.
    const sameLevel = { id: request.id, companyId, status: "PENDING" as const, currentLevel: request.currentLevel, dueAt: request.dueAt };

    if (!request.remindedAt) {
      const approvers = [...step.userIds, ...(await delegates(db, companyId, request.module, step.userIds, today))].filter((id) => !excluded.has(id));
      await db.$transaction(async (tx) => {
        const claimed = await tx.approvalRequest.updateMany({ where: { ...sameLevel, remindedAt: null }, data: { remindedAt: now } });
        if (!claimed.count) return;
        const sent = await notifyUsers(tx, approvers, { type: "APPROVAL", title: clip(`Approval overdue: ${request.title}`), body: `${label} is past its deadline and waiting for your decision.`, link: link(request.id) });
        await writeAudit({ companyId, action: "APPROVAL_SLA_REMINDER", entity: "ApprovalRequest", entityId: request.id, meta: { module: request.module, level: request.currentLevel, dueAt: request.dueAt!.toISOString(), notified: sent } }, tx);
        result.reminded++;
        result.notifications += sent;
      });
    }

    const margin = (step.slaHours ?? 0) * HOUR;
    if (!request.escalatedAt && margin > 0 && now.getTime() >= request.dueAt.getTime() + margin) {
      admins ??= (await db.user.findMany({ where: { companyId, isActive: true, role: "ADMIN" }, select: { id: true }, orderBy: { createdAt: "asc" } })).map((u) => u.id);
      const targets = admins.filter((id) => !excluded.has(id));
      const hours = Math.floor((now.getTime() - request.dueAt.getTime()) / HOUR);
      await db.$transaction(async (tx) => {
        const claimed = await tx.approvalRequest.updateMany({ where: { ...sameLevel, escalatedAt: null }, data: { escalatedAt: now } });
        if (!claimed.count) return;
        const sent = await notifyUsers(tx, targets, { type: "APPROVAL", title: clip(`Escalated: ${request.title}`), body: `${label} is ${hours} hours past its deadline. Follow up with the approvers; nothing was reassigned.`, link: link(request.id) });
        await writeAudit({ companyId, action: "APPROVAL_SLA_ESCALATED", entity: "ApprovalRequest", entityId: request.id, meta: { module: request.module, level: request.currentLevel, dueAt: request.dueAt!.toISOString(), notified: sent } }, tx);
        result.escalated++;
        result.notifications += sent;
      });
    }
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
