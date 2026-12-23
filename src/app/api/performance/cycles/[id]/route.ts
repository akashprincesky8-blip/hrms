import { z } from "zod";
import type { CycleStatus } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyUsers } from "@/lib/notify";
import { parseDateOnly } from "@/lib/utils";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { CYCLE_ACTIONS, appraisalLabel, cycleConfigLocked, readSlabs, readWeightage, scoreDistribution, slabFor } from "@/lib/performance";
import { calibratableWhere, num, readScores } from "@/lib/handlers/appraisal";
import { ROLES, cycleBody, cycleView, employeeName } from "../../_lib/shared";

/**
 * One cycle. GET gives calibrators the calibration grid (appraisals of the
 * employees in their calibrate scope, with scores, ratings, recommended
 * increments and the score distribution by slab); others get the cycle only.
 * PATCH / DELETE / POST (phase moves) need performance.calibrate company-wide.
 * Weightage and slabs cannot change once reviews have started.
 */

type Ctx = { params: Promise<{ id: string }> };

async function cycleOr404(companyId: string, id: string) {
  const cycle = await db.appraisalCycle.findFirst({ where: { id, companyId } });
  if (!cycle) throw new ApiError(404, "Appraisal cycle not found");
  return cycle;
}

export const GET = handle<Ctx>(async (_req, { params }) => {
  const session = await requireAuth([...ROLES]);
  const { id } = await params;
  const [calibrate, review, goals] = await Promise.all([
    permissionScope(session, "performance.calibrate"), permissionScope(session, "performance.review"), permissionScope(session, "performance.goals.manage"),
  ]);
  if (calibrate === "NONE" && review === "NONE" && goals === "NONE") return jsonError("You do not have permission for this action", 403);
  const cycle = await cycleOr404(session.companyId, id);
  if (calibrate === "NONE") {
    if (cycle.status === "DRAFT") return jsonError("Appraisal cycle not found", 404);
    return Response.json({ cycle: cycleView(cycle, { showIncrements: false }), viewer: { canManage: false, canCalibrate: false } });
  }

  const scope = await calibratableWhere(session);
  const employees = await db.employee.findMany({
    where: { AND: [{ companyId: session.companyId }, scope] },
    select: {
      id: true, employeeCode: true, firstName: true, lastName: true, status: true, dateOfLeaving: true, dateOfJoining: true,
      department: { select: { name: true } }, designation: { select: { title: true } }, manager: { select: { firstName: true, lastName: true } },
    },
    orderBy: { employeeCode: "asc" },
    take: 5000,
  });
  const byId = new Map(employees.map((e) => [e.id, e]));
  const appraisals = await db.appraisal.findMany({ where: { companyId: session.companyId, cycleId: cycle.id, employeeId: { in: [...byId.keys()] } }, orderBy: { createdAt: "asc" } });
  const increments = await db.salaryIncrement.findMany({ where: { companyId: session.companyId, id: { in: appraisals.map((a) => a.incrementId).filter((v): v is string => !!v) } }, select: { id: true, status: true, effectiveFrom: true } });
  const slabs = readSlabs(cycle.slabsJson);

  const rows = appraisals.map((a) => {
    const e = byId.get(a.employeeId)!;
    const scores = readScores(a.scoreJson);
    const reviewed = ["CALIBRATION", "PENDING_APPROVAL", "APPROVED"].includes(a.status);
    const managerScore = reviewed ? scores.manager?.score ?? null : null;
    const finalScore = scores.calibration?.score ?? null;
    const shown = finalScore ?? (reviewed ? managerScore : null);
    return {
      id: a.id, status: a.status, statusLabel: appraisalLabel(a.status),
      employee: { id: e.id, employeeCode: e.employeeCode, name: employeeName(e), department: e.department?.name ?? null, designation: e.designation?.title ?? null, manager: e.manager ? employeeName(e.manager) : null },
      selfScore: a.submittedAt ? scores.self?.score ?? null : null,
      managerScore,
      finalScore,
      slab: slabFor(shown, slabs)?.label ?? null,
      finalRating: num(a.finalRating),
      recommendedIncrementPct: num(a.recommendedIncrementPct),
      slabIncrementPct: scores.calibration?.slabIncrementPct ?? null,
      scoreOverridden: !!scores.calibration?.scoreOverridden,
      incrementOverridden: !!scores.calibration?.incrementOverridden,
      effectiveFrom: scores.calibration?.effectiveFrom ?? null,
      rejectionNote: scores.calibration?.rejectionNote ?? null,
      approvalRequestId: a.approvalRequestId,
      increment: increments.find((i) => i.id === a.incrementId) ?? null,
    };
  });
  const launched = new Set(appraisals.map((a) => a.employeeId));
  const eligible = employees.filter((e) => !launched.has(e.id) && e.status !== "EXITED" && !e.dateOfLeaving && e.dateOfJoining <= cycle.periodTo).length;
  const finalOnly = scoreDistribution(rows.map((r) => r.finalScore), slabs);
  const provisional = scoreDistribution(rows.map((r) => r.finalScore ?? r.managerScore), slabs);
  return Response.json({
    cycle: { ...cycleView(cycle, { showIncrements: true }), weightageJson: readWeightage(cycle.weightageJson), slabsJson: slabs, configLocked: cycleConfigLocked(cycle.status) },
    appraisals: rows,
    distribution: { final: finalOnly, provisional },
    eligible,
    viewer: { canManage: calibrate === "COMPANY", canCalibrate: true },
  });
});

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
// Zero-weight keys carry no meaning, so dropping or adding one is not a change.
const sortedWeightage = (json: unknown) => Object.entries(readWeightage(json)).filter(([, w]) => w > 0).sort(([a], [b]) => a.localeCompare(b));

export const PATCH = handle<Ctx>(async (req, { params }) => {
  const session = await requireAuth([...ROLES]);
  await requirePermission(session, "performance.calibrate", "COMPANY");
  const { id } = await params;
  const parsed = cycleBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the cycle details"));
  const d = parsed.data;
  const periodFrom = parseDateOnly(d.periodFrom)!;
  const periodTo = parseDateOnly(d.periodTo)!;
  if (periodTo < periodFrom) return jsonError("The period must end on or after its start");
  const selfReviewDue = d.selfReviewDue ? parseDateOnly(d.selfReviewDue) : null;
  const managerReviewDue = d.managerReviewDue ? parseDateOnly(d.managerReviewDue) : null;
  if (selfReviewDue && managerReviewDue && managerReviewDue < selfReviewDue) return jsonError("The manager review is due on or after the self review");

  const updated = await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "AppraisalCycle" WHERE id = ${id} AND "companyId" = ${session.companyId} FOR UPDATE`;
    if (!rows.length) throw new ApiError(404, "Appraisal cycle not found");
    const cycle = await tx.appraisalCycle.findUniqueOrThrow({ where: { id } });
    if (cycle.status === "CLOSED") throw new ApiError(409, "A closed cycle cannot be changed");
    const configChanged = !sameJson(sortedWeightage(cycle.weightageJson), sortedWeightage(d.weightage)) || !sameJson(readSlabs(cycle.slabsJson), readSlabs(d.slabs));
    if (configChanged && cycleConfigLocked(cycle.status)) throw new ApiError(409, "Weightage and rating slabs are locked once reviews have started");
    const saved = await tx.appraisalCycle.update({
      where: { id },
      data: {
        name: d.name, periodFrom, periodTo, selfReviewDue, managerReviewDue,
        ...(configChanged ? { weightageJson: d.weightage, slabsJson: d.slabs } : {}),
      },
    });
    if (!sameJson([cycle.name, cycle.periodFrom, cycle.periodTo], [saved.name, saved.periodFrom, saved.periodTo])) {
      await tx.appraisal.updateMany({ where: { companyId: session.companyId, cycleId: id }, data: { cycleName: saved.name, periodFrom, periodTo } });
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_CYCLE_UPDATED", entity: "AppraisalCycle", entityId: id, meta: { name: d.name, configChanged, ...(configChanged ? { weightage: d.weightage, slabs: d.slabs } : {}) } }, tx);
    return saved;
  });
  return Response.json({ cycle: cycleView(updated, { showIncrements: true }) });
});

export const DELETE = handle<Ctx>(async (_req, { params }) => {
  const session = await requireAuth([...ROLES]);
  await requirePermission(session, "performance.calibrate", "COMPANY");
  const { id } = await params;
  await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "AppraisalCycle" WHERE id = ${id} AND "companyId" = ${session.companyId} FOR UPDATE`;
    if (!rows.length) throw new ApiError(404, "Appraisal cycle not found");
    const cycle = await tx.appraisalCycle.findUniqueOrThrow({ where: { id } });
    if (cycle.status !== "DRAFT") throw new ApiError(409, "Only a draft cycle can be deleted");
    if (await tx.appraisal.count({ where: { companyId: session.companyId, cycleId: id } })) throw new ApiError(409, "Appraisals were already launched in this cycle");
    await tx.appraisalCycle.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_CYCLE_DELETED", entity: "AppraisalCycle", entityId: id, meta: { name: cycle.name } }, tx);
  });
  return Response.json({ ok: true });
});

const actionBody = z.object({ action: z.enum(Object.keys(CYCLE_ACTIONS) as [keyof typeof CYCLE_ACTIONS, ...(keyof typeof CYCLE_ACTIONS)[]]) });

export const POST = handle<Ctx>(async (req, { params }) => {
  const session = await requireAuth([...ROLES]);
  await requirePermission(session, "performance.calibrate", "COMPANY");
  const { id } = await params;
  const parsed = actionBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose an action"));
  const [from, to] = CYCLE_ACTIONS[parsed.data.action];
  const cycle = await db.$transaction(async (tx) => {
    const current = await tx.appraisalCycle.findFirst({ where: { id, companyId: session.companyId } });
    if (!current) throw new ApiError(404, "Appraisal cycle not found");
    if (current.status !== from) throw new ApiError(409, `This cycle is ${current.status.toLowerCase()}; that step needs it to be ${from.toLowerCase()}`);
    if (to === "CLOSED" && await tx.appraisal.count({ where: { companyId: session.companyId, cycleId: id, status: "PENDING_APPROVAL" } })) {
      throw new ApiError(409, "Some appraisals are still waiting for approval; decide them before closing the cycle");
    }
    const claimed = await tx.appraisalCycle.updateMany({ where: { id, status: from as CycleStatus }, data: { status: to as CycleStatus } });
    if (claimed.count !== 1) throw new ApiError(409, "This cycle changed while you were working; reload and try again");
    if (to === "OPEN" || to === "REVIEW") {
      const launched = await tx.appraisal.findMany({ where: { companyId: session.companyId, cycleId: id }, select: { employeeId: true } });
      const users = await tx.user.findMany({ where: { companyId: session.companyId, isActive: true, employee: { is: { id: { in: launched.map((a) => a.employeeId) } } } }, select: { id: true } });
      await notifyUsers(tx, users.map((u) => u.id), {
        type: "PERFORMANCE", link: "/performance",
        title: to === "OPEN" ? `Appraisal ${current.name}: set your goals` : `Appraisal ${current.name}: reviews are open`,
      });
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_CYCLE_PHASE", entity: "AppraisalCycle", entityId: id, meta: { from, to } }, tx);
    return tx.appraisalCycle.findUniqueOrThrow({ where: { id } });
  });
  return Response.json({ cycle: cycleView(cycle, { showIncrements: true }) });
});
