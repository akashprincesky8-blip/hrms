import type { Appraisal, AppraisalCycle, ApprovalRequest, Goal, Prisma, Role } from "@prisma/client";
import { db } from "../db";
import { ApiError } from "../errors";
import { registerApprovalHandler } from "../approval-handlers";
import { startApproval } from "../approvals";
import { writeAudit } from "../audit";
import { notifyEmployee, personName } from "../notify";
import { permissionScope } from "../permissions";
import { allOf, plantEmployeeFilter, scopedEmployeeWhere } from "../plant-scope";
import { parseDateOnly } from "../utils";
import { computeScore, readSlabs, readWeightage, slabFor, type ScoreResult } from "../performance";
import { proposeIncrement } from "./increment";

/**
 * Appraisal approvals (module APPRAISAL) and the server-side helpers the
 * performance APIs share.
 *
 *   HR submits a calibrated appraisal -> PENDING_APPROVAL + APPRAISAL approval
 *   approved -> APPROVED; when the recommended increment is above zero and HR
 *     chose an effective month at calibration, an INCREMENT is PROPOSED through
 *     proposeIncrement (sourceRef "appraisal:<id>", kind INCREMENT, percent =
 *     recommended percent). That increment goes through its own INCREMENT
 *     approval; nothing here writes salary. A proposal that cannot be made
 *     (no basic salary, a processed payroll month, an open increment from that
 *     date) fails the approval with the reason, so the appraisal and its
 *     increment never disagree: reject it, fix the month at calibration, and
 *     submit again.
 *   rejected / cancelled -> back to CALIBRATION with the approver's note.
 */

type Tx = Prisma.TransactionClient;
type Client = Tx | typeof db;
export type PerfSession = { sub: string; role: Role; companyId: string; employeeId?: string | null };

export const APPRAISAL_ENTITY = "Appraisal";
export const APPRAISAL_MODULE = "APPRAISAL";
export const appraisalLink = (id: string) => `/performance/${encodeURIComponent(id)}`;
export const appraisalSourceRef = (id: string) => `appraisal:${id}`;

// ---------- scoreJson ----------

export interface ReviewSnapshot {
  components: Record<string, number>;
  score: number | null;
  working: string[];
  comments?: string | null;
  savedAt: string;
  byUserId: string;
}
export interface CalibrationSnapshot {
  computedScore: number | null;
  score: number;
  scoreOverridden: boolean;
  scoreReason: string | null;
  slabLabel: string;
  rating: number;
  slabIncrementPct: number;
  incrementPct: number;
  incrementOverridden: boolean;
  incrementReason: string | null;
  effectiveFrom: string | null;
  byUserId: string;
  at: string;
  rejectionNote?: string | null;
}
export interface AppraisalScores {
  self?: ReviewSnapshot;
  manager?: ReviewSnapshot;
  calibration?: CalibrationSnapshot;
  /** Why the reviewer returned the goal sheet. */
  goalsNote?: string | null;
}

export function readScores(json: Prisma.JsonValue | null | undefined): AppraisalScores {
  return json && typeof json === "object" && !Array.isArray(json) ? (json as unknown as AppraisalScores) : {};
}
export const scoresJson = (scores: AppraisalScores) => scores as unknown as Prisma.InputJsonObject;

export const num = (value: Prisma.Decimal | number | null | undefined) => (value == null ? null : Number(value.toString()));

/** computeScore with range errors as 400s. */
export function scoreOf(cycle: Pick<AppraisalCycle, "weightageJson">, goals: { id: string; title: string; weightage: number; score: number | null }[], components: Record<string, number | null | undefined>): ScoreResult {
  try {
    return computeScore({ weightage: readWeightage(cycle.weightageJson), goals, components });
  } catch (error) {
    if (error instanceof RangeError) throw new ApiError(400, error.message);
    throw error;
  }
}

export function ratingFor(cycle: Pick<AppraisalCycle, "slabsJson">, score: number | null) {
  return slabFor(score, readSlabs(cycle.slabsJson));
}

// ---------- access ----------

const NOBODY: Prisma.EmployeeWhereInput = { id: { in: [] } };

/**
 * Employees whose appraisal the session may review: its reporting line
 * (direct reports, whatever the role) or the performance.review scope,
 * never the session's own record, always within its plants.
 */
export async function reviewableWhere(session: PerfSession): Promise<Prisma.EmployeeWhereInput> {
  const scope = await permissionScope(session, "performance.review");
  if (scope === "NONE") return NOBODY;
  const me = session.employeeId ?? null;
  const scoped = await scopedEmployeeWhere(session, scope);
  const line = me ? allOf({ managerId: me }, await plantEmployeeFilter(session)) : NOBODY;
  return { AND: [{ OR: [scoped, line] }, ...(me ? [{ id: { not: me } }] : [])] };
}

/** Employees the session may calibrate (HR scope), never itself. */
export async function calibratableWhere(session: PerfSession): Promise<Prisma.EmployeeWhereInput> {
  const scope = await permissionScope(session, "performance.calibrate");
  if (scope === "NONE") return NOBODY;
  const me = session.employeeId ?? null;
  return allOf(await scopedEmployeeWhere(session, scope), me ? { id: { not: me } } : {});
}

/** Employees whose goals the session may set from the manager side (goals.manage beyond OWN, or reviewers). */
export async function goalSettableWhere(session: PerfSession): Promise<Prisma.EmployeeWhereInput> {
  const scope = await permissionScope(session, "performance.goals.manage");
  const me = session.employeeId ?? null;
  const parts: Prisma.EmployeeWhereInput[] = [await reviewableWhere(session)];
  if (scope !== "NONE" && scope !== "OWN") parts.push(allOf(await scopedEmployeeWhere(session, scope), me ? { id: { not: me } } : {}));
  return { OR: parts };
}

async function matches(client: Client, companyId: string, employeeId: string, where: Prisma.EmployeeWhereInput) {
  return !!(await client.employee.findFirst({ where: { AND: [{ id: employeeId, companyId }, where] }, select: { id: true } }));
}

export interface AppraisalAccess {
  isSelf: boolean;
  /** Own goals: needs performance.goals.manage (OWN or wider). */
  ownGoals: boolean;
  /** Manager-side goal setting. */
  teamGoals: boolean;
  review: boolean;
  calibrate: boolean;
}

export async function appraisalAccess(session: PerfSession, employeeId: string, client: Client = db): Promise<AppraisalAccess> {
  const isSelf = !!session.employeeId && session.employeeId === employeeId;
  const goalsScope = await permissionScope(session, "performance.goals.manage");
  const [review, calibrate, teamGoals] = isSelf
    ? [false, false, false]
    : await Promise.all([
      matches(client, session.companyId, employeeId, await reviewableWhere(session)),
      matches(client, session.companyId, employeeId, await calibratableWhere(session)),
      matches(client, session.companyId, employeeId, await goalSettableWhere(session)),
    ]);
  return { isSelf, ownGoals: isSelf && goalsScope !== "NONE", teamGoals, review, calibrate };
}

export function canSee(access: AppraisalAccess) {
  return access.isSelf || access.review || access.calibrate || access.teamGoals;
}

// ---------- loading ----------

export type LoadedAppraisal = { appraisal: Appraisal; cycle: AppraisalCycle; goals: Goal[] };

/** Lock the appraisal row for this transaction, then load it with its cycle and goals. */
export async function lockAppraisal(tx: Tx, companyId: string, id: string): Promise<LoadedAppraisal> {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Appraisal" WHERE id = ${id} AND "companyId" = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Appraisal not found");
  return loadAppraisal(tx, companyId, id);
}

export async function loadAppraisal(client: Client, companyId: string, id: string): Promise<LoadedAppraisal> {
  const appraisal = await client.appraisal.findFirst({ where: { id, companyId } });
  if (!appraisal?.cycleId) throw new ApiError(404, "Appraisal not found");
  const cycle = await client.appraisalCycle.findFirst({ where: { id: appraisal.cycleId, companyId } });
  if (!cycle) throw new ApiError(404, "Appraisal not found");
  const goals = await client.goal.findMany({ where: { appraisalId: appraisal.id, companyId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  return { appraisal, cycle, goals };
}

/** Move status only if it is still `from` (two people acting at once cannot both win). */
export async function claimStatus(tx: Tx, appraisal: Appraisal, from: string | string[], data: Prisma.AppraisalUpdateManyMutationInput) {
  const claimed = await tx.appraisal.updateMany({ where: { id: appraisal.id, status: Array.isArray(from) ? { in: from } : from }, data });
  if (claimed.count !== 1) throw new ApiError(409, "This appraisal changed while you were working; reload and try again");
  return tx.appraisal.findUniqueOrThrow({ where: { id: appraisal.id } });
}

// ---------- submit for approval ----------

export async function submitAppraisal(tx: Tx, session: PerfSession, loaded: LoadedAppraisal) {
  const { appraisal, cycle } = loaded;
  if (cycle.status !== "CALIBRATION") throw new ApiError(409, "Appraisals are submitted for approval during the cycle's calibration phase");
  if (appraisal.status !== "CALIBRATION") throw new ApiError(409, "Only an appraisal in calibration can be submitted");
  const calibration = readScores(appraisal.scoreJson).calibration;
  if (!calibration || appraisal.finalRating == null) throw new ApiError(409, "Calibrate this appraisal (final score and increment) before submitting it");
  const employee = await tx.employee.findFirst({ where: { id: appraisal.employeeId, companyId: session.companyId }, select: { firstName: true, lastName: true, employeeCode: true } });
  if (!employee) throw new ApiError(404, "Employee not found");
  const approval = await startApproval(tx, {
    companyId: session.companyId, module: APPRAISAL_MODULE, entityType: APPRAISAL_ENTITY, entityId: appraisal.id,
    // No rating or increment in the title: it reaches approvers' notifications.
    title: `Appraisal: ${personName(employee)} (${employee.employeeCode}) - ${cycle.name}`,
    requesterUserId: session.sub, subjectEmployeeId: appraisal.employeeId,
  });
  const updated = await claimStatus(tx, appraisal, "CALIBRATION", { status: "PENDING_APPROVAL", approvalRequestId: approval.id });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_SUBMITTED", entity: APPRAISAL_ENTITY, entityId: appraisal.id, meta: { cycleId: cycle.id, approvalRequestId: approval.id } }, tx);
  return updated;
}

// ---------- approval outcome ----------

async function deciderOf(tx: Tx, request: ApprovalRequest, decision: "APPROVED" | "REJECTED" | "CANCELLED") {
  return tx.approvalAction.findFirst({ where: { requestId: request.id, decision }, orderBy: { createdAt: "desc" }, select: { actorUserId: true, comment: true } });
}

export async function applyAppraisalOutcome(tx: Tx, request: ApprovalRequest, outcome: "APPROVED" | "REJECTED" | "CANCELLED") {
  const appraisal = await tx.appraisal.findFirst({ where: { id: request.entityId, companyId: request.companyId } });
  if (!appraisal || appraisal.approvalRequestId !== request.id || appraisal.status !== "PENDING_APPROVAL") {
    if (outcome === "APPROVED") throw new ApiError(409, "This appraisal is no longer waiting for this approval");
    return;
  }
  const cycle = await tx.appraisalCycle.findFirst({ where: { id: appraisal.cycleId ?? "", companyId: request.companyId } });
  if (!cycle) throw new ApiError(404, "Appraisal cycle not found");
  const decider = await deciderOf(tx, request, outcome);
  const scores = readScores(appraisal.scoreJson);

  if (outcome !== "APPROVED") {
    const note = decider?.comment ?? (outcome === "CANCELLED" ? "Approval request was cancelled" : null);
    if (scores.calibration) scores.calibration.rejectionNote = note;
    await claimStatus(tx, appraisal, "PENDING_APPROVAL", { status: "CALIBRATION", scoreJson: scoresJson(scores) });
    await writeAudit({ companyId: request.companyId, userId: decider?.actorUserId ?? undefined, action: `APPRAISAL_${outcome}`, entity: APPRAISAL_ENTITY, entityId: appraisal.id, meta: { approvalRequestId: request.id, note } }, tx);
    return;
  }

  await claimStatus(tx, appraisal, "PENDING_APPROVAL", { status: "APPROVED" });
  const pct = num(appraisal.recommendedIncrementPct) ?? 0;
  const effectiveFrom = scores.calibration?.effectiveFrom ? parseDateOnly(scores.calibration.effectiveFrom) : null;
  let incrementId: string | null = null;
  if (pct > 0 && effectiveFrom) {
    const sourceRef = appraisalSourceRef(appraisal.id);
    const existing = await tx.salaryIncrement.findFirst({ where: { companyId: request.companyId, sourceRef, status: { in: ["PENDING", "APPROVED", "APPLIED"] } }, select: { id: true } });
    if (existing) {
      incrementId = existing.id;
    } else {
      // The calibrator who submitted is the proposer, so the increment's own
      // approval is decided by someone else (the engine drops the requester).
      const proposerId = request.requesterUserId ?? decider?.actorUserId;
      const proposer = proposerId ? await tx.user.findFirst({ where: { id: proposerId, companyId: request.companyId }, select: { id: true, employee: { select: { id: true } } } }) : null;
      if (!proposer) throw new ApiError(409, "The person who submitted this appraisal no longer exists; reject it and submit again");
      const increment = await proposeIncrement(tx, { sub: proposer.id, companyId: request.companyId, employeeId: proposer.employee?.id ?? null }, {
        employeeId: appraisal.employeeId, kind: "INCREMENT", effectiveFrom, percent: pct,
        reason: `Appraisal ${cycle.name}: rated ${scores.calibration?.slabLabel ?? "final"}`,
        sourceRef,
      });
      incrementId = increment.id;
    }
    await tx.appraisal.update({ where: { id: appraisal.id }, data: { incrementId } });
  }
  await writeAudit({ companyId: request.companyId, userId: decider?.actorUserId ?? undefined, action: "APPRAISAL_APPROVED", entity: APPRAISAL_ENTITY, entityId: appraisal.id, meta: { approvalRequestId: request.id, incrementId } }, tx);
  await notifyEmployee(tx, request.companyId, appraisal.employeeId, { type: "PERFORMANCE", title: `Your appraisal for ${cycle.name} is final`, link: appraisalLink(appraisal.id) });
}

registerApprovalHandler(APPRAISAL_MODULE, {
  onApproved: (tx, request) => applyAppraisalOutcome(tx, request, "APPROVED"),
  onRejected: (tx, request) => applyAppraisalOutcome(tx, request, "REJECTED"),
  onCancelled: (tx, request) => applyAppraisalOutcome(tx, request, "CANCELLED"),
  describe: (request) => `${request.title}. Approving finalises the rating; a recommended increment is then proposed for its own approval.`,
});
