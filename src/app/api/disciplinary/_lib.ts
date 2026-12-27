/**
 * Shared by the disciplinary routes (not a route file): the case detail as
 * the viewer may see it. Access rules live in src/lib/disciplinary.ts.
 */
import { db } from "@/lib/db";
import { approvalHistory, approvalPeople, companyToday } from "@/lib/approvals";
import { permissionScope } from "@/lib/permissions";
import { appealDeciderConflict, caseAccess, caseInclude, canManageCase, DISCIPLINARY_ENTITY, presentCase, type Viewer } from "@/lib/disciplinary";
import { fineApprovalNotice, fineDecisionWarning, loadDisciplinePolicy } from "@/lib/discipline-pay";
import { wagesOn } from "@/lib/encashment";

/**
 * Warnings for a fine at decision time against the employee's contracted
 * monthly gross wages today: `decider` (fineDecisionWarning in
 * src/lib/discipline-pay.ts, with the figures) for the person deciding, and
 * `approvers` (fineApprovalNotice, no wage figures) stored on the approval so
 * its approvers see it in the inbox. Without verified wages both say that the
 * cap cannot be checked. Never blocks the decision.
 */
export async function fineWarnings(companyId: string, employeeId: string, fineAmount: number): Promise<{ decider: string | null; approvers: string | null }> {
  const { policy } = await loadDisciplinePolicy(db, companyId);
  let monthlyWages: number;
  try {
    monthlyWages = (await wagesOn(db, employeeId, await companyToday(db, companyId))).gross;
  } catch {
    const unchecked = `The employee's salary is not set up, so the fine could not be checked against the ${policy.fineCapPercent}% monthly cap. Payroll recovers at most that share of each month's wages.`;
    return { decider: unchecked, approvers: unchecked };
  }
  return { decider: fineDecisionWarning({ fineAmount, monthlyWages, policy }), approvers: fineApprovalNotice({ fineAmount, monthlyWages, policy }) };
}

/** The decider's warning only (see fineWarnings). */
export async function fineWarning(companyId: string, employeeId: string, fineAmount: number): Promise<string | null> {
  return (await fineWarnings(companyId, employeeId, fineAmount)).decider;
}

export async function loadCase(session: Viewer, id: string) {
  const kase = await db.disciplinaryCase.findFirst({ where: { id, companyId: session.companyId }, include: caseInclude });
  if (!kase) return null;
  const access = await caseAccess(session, kase);
  if (access === "NONE") return null;
  return { kase, access };
}

export async function caseDetail(session: Viewer, id: string) {
  const found = await loadCase(session, id);
  if (!found) return null;
  const { kase, access } = found;
  const today = await companyToday(db, session.companyId);
  const letters = access === "RAISER" ? [] : await db.issuedLetter.findMany({
    where: { companyId: session.companyId, entityType: DISCIPLINARY_ENTITY, entityId: kase.id, ...(access === "SUBJECT" ? { employeeId: kase.employeeId } : {}) },
    select: { id: true, kind: true, refNo: true, subject: true, issuedOn: true }, orderBy: { createdAt: "asc" },
  });
  if (access !== "FULL") {
    const canWithdraw = access === "RAISER" && kase.createdById === session.sub && kase.status === "OPEN" && !kase.events.some((e) => e.letterId);
    return { case: presentCase(kase, access, { today, letters }), viewer: { access, canManage: false, canWithdraw, canDecideAppeal: false } };
  }
  const approvals = await approvalHistory(session.companyId, DISCIPLINARY_ENTITY, kase.id);
  const people = await approvalPeople(session.companyId, [
    kase.createdById, kase.decidedById, ...kase.events.map((e) => e.byUserId), ...approvals.flatMap((a) => [a.requesterUserId, ...a.actions.map((x) => x.actorUserId)]),
  ]);
  const canManage = await canManageCase(session, kase);
  const templates = canManage
    ? await db.letterTemplate.findMany({ where: { companyId: session.companyId, isActive: true, kind: { in: ["SHOW_CAUSE", "APPEAL_DECISION"] } }, select: { id: true, kind: true, name: true }, orderBy: { name: "asc" } })
    : [];
  const decideScope = await permissionScope(session, "disciplinary.decide");
  return {
    case: presentCase(kase, "FULL", { today, people, letters }),
    approvals: approvals.map((a) => ({
      id: a.id, status: a.status, createdAt: a.createdAt, title: a.title, requestedBy: a.requesterUserId ? people[a.requesterUserId]?.name ?? null : null,
      actions: a.actions.map((x) => ({ decision: x.decision, comment: x.comment, createdAt: x.createdAt, by: people[x.actorUserId]?.name ?? null })),
    })),
    templates,
    viewer: {
      access, canManage, canWithdraw: canManage,
      // Not the person who took or proposed the original action (see appealDeciderConflict).
      canDecideAppeal: canManage && decideScope !== "NONE" && kase.status === "APPEALED" && !appealDeciderConflict(kase, session.sub),
    },
  };
}
