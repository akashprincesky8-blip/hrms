import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyUsers } from "@/lib/notify";
import { companyDay } from "@/lib/lifecycle";
import { isMonthStart, isoDay } from "@/lib/salary";
import { parseDateOnly } from "@/lib/utils";
import { MAX_INCREMENT_PERCENT, appraisalLabel, componentLabel, manualComponents, readSlabs, readWeightage, slabFor } from "@/lib/performance";
import {
  APPRAISAL_ENTITY, appraisalAccess, appraisalLink, canSee, claimStatus, loadAppraisal, lockAppraisal, num, readScores, scoreOf, scoresJson, submitAppraisal,
  type AppraisalAccess, type LoadedAppraisal, type PerfSession,
} from "@/lib/handlers/appraisal";
import { ROLES, cycleView, employeeName, goalView, optionalDate, scoreSchema } from "../../_lib/shared";

/**
 * One appraisal.
 *
 * GET: what the viewer may see. The employee sees their goals and self
 * review, and the manager's scores and final rating only once approved;
 * reviewers see self and manager reviews and the final rating once approved;
 * calibrators see everything including the recommended increment.
 *
 * POST actions:
 *   self-review    the employee, cycle in REVIEW, goals approved (save or submit)
 *   manager-review a reviewer (reporting line or performance.review scope),
 *                  cycle in REVIEW, after the self review (or once the self
 *                  review due date has passed); submitting moves to CALIBRATION
 *   calibrate      performance.calibrate, cycle in CALIBRATION: final score
 *                  (manager's computed score, or an override with a reason),
 *                  increment from the slab (or an override with a reason) and
 *                  the effective month of that increment
 *   submit         performance.calibrate: APPRAISAL approval
 */

type Ctx = { params: Promise<{ id: string }> };

function capabilities(loaded: LoadedAppraisal, access: AppraisalAccess, today: Date) {
  const { appraisal, cycle } = loaded;
  const goalPhase = cycle.status === "OPEN" || cycle.status === "REVIEW";
  const selfDuePassed = !!cycle.selfReviewDue && today > cycle.selfReviewDue;
  return {
    editGoals: goalPhase && ((access.ownGoals && appraisal.status === "GOAL_SETTING") || (access.teamGoals && ["GOAL_SETTING", "GOALS_SUBMITTED"].includes(appraisal.status))),
    submitGoals: goalPhase && (access.ownGoals || access.teamGoals) && appraisal.status === "GOAL_SETTING",
    approveGoals: goalPhase && access.review && ["GOAL_SETTING", "GOALS_SUBMITTED"].includes(appraisal.status),
    returnGoals: goalPhase && access.review && appraisal.status === "GOALS_SUBMITTED",
    selfReview: cycle.status === "REVIEW" && access.isSelf && appraisal.status === "GOALS_APPROVED",
    managerReview: cycle.status === "REVIEW" && access.review && (appraisal.status === "SELF_SUBMITTED" || (appraisal.status === "GOALS_APPROVED" && selfDuePassed)),
    calibrate: cycle.status === "CALIBRATION" && access.calibrate && appraisal.status === "CALIBRATION",
    submit: cycle.status === "CALIBRATION" && access.calibrate && appraisal.status === "CALIBRATION" && appraisal.finalRating != null,
  };
}

export const GET = handle<Ctx>(async (_req, { params }) => {
  const session = await requireAuth([...ROLES]);
  const { id } = await params;
  const loaded = await loadAppraisal(db, session.companyId, id);
  const { appraisal, cycle, goals } = loaded;
  const access = await appraisalAccess(session, appraisal.employeeId);
  if (!canSee(access)) return jsonError("Appraisal not found", 404);
  const today = await companyDay(session.companyId);
  const employee = await db.employee.findFirst({
    where: { id: appraisal.employeeId, companyId: session.companyId },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, designation: { select: { title: true } }, department: { select: { name: true } }, manager: { select: { firstName: true, lastName: true } } },
  });
  if (!employee) return jsonError("Appraisal not found", 404);

  const approved = appraisal.status === "APPROVED";
  const staff = access.review || access.calibrate || access.teamGoals;
  const showManager = staff || approved;
  // A self review is the employee's own until they submit it.
  const showSelf = access.isSelf || !!appraisal.submittedAt;
  const scores = readScores(appraisal.scoreJson);
  const weightage = readWeightage(cycle.weightageJson);
  const calibration = scores.calibration;
  const increment = access.calibrate && appraisal.incrementId
    ? await db.salaryIncrement.findFirst({ where: { id: appraisal.incrementId, companyId: session.companyId }, select: { id: true, status: true, effectiveFrom: true } })
    : null;

  return Response.json({
    appraisal: {
      id: appraisal.id, status: appraisal.status, statusLabel: appraisalLabel(appraisal.status),
      submittedAt: appraisal.submittedAt, reviewedAt: appraisal.reviewedAt, approvalRequestId: staff ? appraisal.approvalRequestId : null,
      goalsNote: scores.goalsNote ?? null,
      strengths: showManager ? appraisal.strengths : null,
      improvements: showManager ? appraisal.improvements : null,
    },
    cycle: cycleView(cycle, { showIncrements: access.calibrate }),
    employee: { id: employee.id, employeeCode: employee.employeeCode, name: employeeName(employee), designation: employee.designation?.title ?? null, department: employee.department?.name ?? null, manager: employee.manager ? employeeName(employee.manager) : null },
    components: manualComponents(weightage).map((key) => ({ key, label: componentLabel(key), weight: weightage[key] })),
    goals: goals.map((goal) => goalView(goal, { showManager, showSelf })),
    self: showSelf && scores.self ? { components: scores.self.components, score: scores.self.score, working: scores.self.working, comments: scores.self.comments ?? null, rating: num(appraisal.selfRating), savedAt: scores.self.savedAt } : null,
    manager: showManager && scores.manager ? { components: scores.manager.components, score: scores.manager.score, working: scores.manager.working, rating: num(appraisal.managerRating), savedAt: scores.manager.savedAt } : null,
    final: calibration && (access.calibrate || approved) ? {
      score: calibration.score, label: calibration.slabLabel, rating: calibration.rating,
      ...(access.calibrate ? {
        computedScore: calibration.computedScore, scoreOverridden: calibration.scoreOverridden, scoreReason: calibration.scoreReason,
        slabIncrementPct: calibration.slabIncrementPct, incrementPct: num(appraisal.recommendedIncrementPct), incrementOverridden: calibration.incrementOverridden,
        incrementReason: calibration.incrementReason, effectiveFrom: calibration.effectiveFrom, rejectionNote: calibration.rejectionNote ?? null,
      } : {}),
    } : null,
    increment,
    viewer: { ...access, can: capabilities(loaded, access, today) },
  });
});

const goalScores = z.array(z.object({ id: z.string().min(1).max(64), score: scoreSchema.nullable() })).max(50);
const componentScores = z.record(z.string(), scoreSchema.nullable());

const body = z.discriminatedUnion("action", [
  z.object({ action: z.literal("self-review"), goals: goalScores, components: componentScores.optional(), comments: z.string().trim().max(2000).nullable().optional(), submit: z.boolean().default(false) }),
  z.object({
    action: z.literal("manager-review"), goals: goalScores, components: componentScores.default({}),
    strengths: z.string().trim().max(2000).nullable().optional(), improvements: z.string().trim().max(2000).nullable().optional(), submit: z.boolean().default(false),
  }),
  z.object({
    action: z.literal("calibrate"),
    score: scoreSchema.nullable().optional(),
    scoreReason: z.string().trim().max(1000).nullable().optional(),
    incrementPct: z.number().finite().min(0, "Increment cannot be negative").max(MAX_INCREMENT_PERCENT).nullable().optional(),
    incrementReason: z.string().trim().max(1000).nullable().optional(),
    effectiveFrom: optionalDate,
  }),
  z.object({ action: z.literal("submit") }),
]);
type Body = z.infer<typeof body>;

/** Goal scores keyed by goal id; every id must be a goal of this appraisal. */
function scoreMap(loaded: LoadedAppraisal, rows: { id: string; score: number | null }[]) {
  const ids = new Set(loaded.goals.map((g) => g.id));
  const map = new Map<string, number | null>();
  for (const row of rows) {
    if (!ids.has(row.id)) throw new ApiError(400, "A goal in the review does not belong to this appraisal");
    map.set(row.id, row.score);
  }
  return map;
}

function cleanComponents(loaded: LoadedAppraisal, input: Record<string, number | null> | undefined) {
  const allowed = new Set(manualComponents(readWeightage(loaded.cycle.weightageJson)));
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (!allowed.has(key)) throw new ApiError(400, `${componentLabel(key)} is not scored in this cycle`);
    if (value != null) out[key] = value;
  }
  return out;
}

async function selfReview(session: PerfSession, id: string, d: Extract<Body, { action: "self-review" }>) {
  return db.$transaction(async (tx) => {
    const loaded = await lockAppraisal(tx, session.companyId, id);
    const access = await appraisalAccess(session, loaded.appraisal.employeeId, tx);
    if (!access.isSelf) throw new ApiError(403, "Only the employee writes their self review");
    if (!capabilities(loaded, access, await companyDay(session.companyId, tx)).selfReview) {
      throw new ApiError(409, loaded.cycle.status !== "REVIEW" ? "Self reviews open when the cycle reaches the review phase" : "Your goal sheet must be approved before the self review");
    }
    const given = scoreMap(loaded, d.goals);
    for (const goal of loaded.goals) if (given.has(goal.id)) await tx.goal.update({ where: { id: goal.id }, data: { selfScore: given.get(goal.id) } });
    const goals = loaded.goals.map((g) => ({ id: g.id, title: g.title, weightage: g.weightage, score: given.has(g.id) ? given.get(g.id)! : num(g.selfScore) }));
    if (d.submit && goals.some((g) => g.score == null)) throw new ApiError(400, "Score every goal before submitting your self review");
    const components = cleanComponents(loaded, d.components);
    const result = scoreOf(loaded.cycle, goals, components);
    const scores = readScores(loaded.appraisal.scoreJson);
    scores.self = { components, score: result.score, working: result.working, comments: d.comments ?? null, savedAt: new Date().toISOString(), byUserId: session.sub };
    const rating = slabFor(result.score, readSlabs(loaded.cycle.slabsJson))?.rating ?? null;
    const updated = await claimStatus(tx, loaded.appraisal, "GOALS_APPROVED", {
      scoreJson: scoresJson(scores), selfRating: rating,
      ...(d.submit ? { status: "SELF_SUBMITTED", submittedAt: new Date() } : {}),
    });
    if (d.submit) {
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_SELF_SUBMITTED", entity: APPRAISAL_ENTITY, entityId: id, meta: { score: result.score } }, tx);
      if (loaded.appraisal.managerUserId) await notifyUsers(tx, [loaded.appraisal.managerUserId], { type: "PERFORMANCE", title: "A self review is ready for your review", link: appraisalLink(id) });
    }
    return { status: updated.status, score: result };
  });
}

async function managerReview(session: PerfSession, id: string, d: Extract<Body, { action: "manager-review" }>) {
  return db.$transaction(async (tx) => {
    const loaded = await lockAppraisal(tx, session.companyId, id);
    const access = await appraisalAccess(session, loaded.appraisal.employeeId, tx);
    if (!access.review) throw new ApiError(403, "You can review only your reports or employees in your review scope");
    if (!capabilities(loaded, access, await companyDay(session.companyId, tx)).managerReview) {
      throw new ApiError(409, loaded.cycle.status !== "REVIEW" ? "Manager reviews happen in the cycle's review phase" : "The manager review follows the employee's self review (or its due date)");
    }
    const given = scoreMap(loaded, d.goals);
    for (const goal of loaded.goals) if (given.has(goal.id)) await tx.goal.update({ where: { id: goal.id }, data: { managerScore: given.get(goal.id) } });
    const goals = loaded.goals.map((g) => ({ id: g.id, title: g.title, weightage: g.weightage, score: given.has(g.id) ? given.get(g.id)! : num(g.managerScore) }));
    const scores = readScores(loaded.appraisal.scoreJson);
    const components = { ...(scores.manager?.components ?? {}), ...cleanComponents(loaded, d.components) };
    for (const [key, value] of Object.entries(d.components)) if (value == null) delete components[key];
    const result = scoreOf(loaded.cycle, goals, components);
    if (d.submit && !result.complete) throw new ApiError(400, `Score everything before submitting: ${result.missing.join(", ")}`);
    scores.manager = { components, score: result.score, working: result.working, savedAt: new Date().toISOString(), byUserId: session.sub };
    const rating = slabFor(result.score, readSlabs(loaded.cycle.slabsJson))?.rating ?? null;
    const updated = await claimStatus(tx, loaded.appraisal, loaded.appraisal.status, {
      scoreJson: scoresJson(scores), managerRating: rating, goalScore: result.goalScore, competencyScore: components.competencies ?? null,
      strengths: d.strengths ?? null, improvements: d.improvements ?? null, managerUserId: session.sub,
      ...(d.submit ? { status: "CALIBRATION", reviewedAt: new Date() } : {}),
    });
    if (d.submit) await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_MANAGER_REVIEWED", entity: APPRAISAL_ENTITY, entityId: id, meta: { score: result.score, goalScore: result.goalScore, components } }, tx);
    return { status: updated.status, score: result };
  });
}

async function calibrate(session: PerfSession, id: string, d: Extract<Body, { action: "calibrate" }>) {
  return db.$transaction(async (tx) => {
    const loaded = await lockAppraisal(tx, session.companyId, id);
    const access = await appraisalAccess(session, loaded.appraisal.employeeId, tx);
    if (!access.calibrate) throw new ApiError(403, "You do not have permission to calibrate this appraisal");
    if (!capabilities(loaded, access, await companyDay(session.companyId, tx)).calibrate) {
      throw new ApiError(409, loaded.cycle.status !== "CALIBRATION" ? "Calibration opens when the cycle reaches its calibration phase" : "Only an appraisal with a finished manager review (and not yet submitted) can be calibrated");
    }
    const scores = readScores(loaded.appraisal.scoreJson);
    const computed = scores.manager?.score ?? null;
    if (computed == null) throw new ApiError(409, "The manager review has no complete score yet");
    const scoreOverridden = d.score != null && d.score !== computed;
    const scoreReason = d.scoreReason?.trim() || null;
    if (scoreOverridden && (!scoreReason || scoreReason.length < 10)) throw new ApiError(400, "Give a reason of at least 10 characters for changing the score");
    const finalScore = scoreOverridden ? d.score! : computed;
    const slab = slabFor(finalScore, readSlabs(loaded.cycle.slabsJson));
    if (!slab) throw new ApiError(409, "No rating slab covers this score; check the cycle's slabs");
    const incrementOverridden = d.incrementPct != null && d.incrementPct !== slab.incrementPercent;
    const incrementReason = d.incrementReason?.trim() || null;
    if (incrementOverridden && (!incrementReason || incrementReason.length < 10)) throw new ApiError(400, "Give a reason of at least 10 characters for changing the recommended increment");
    if (incrementOverridden && Math.abs(Math.round(d.incrementPct! * 100) - d.incrementPct! * 100) > 1e-6) throw new ApiError(400, "Increment percent can have at most two decimals");
    const incrementPct = incrementOverridden ? d.incrementPct! : slab.incrementPercent;
    const effectiveFrom = d.effectiveFrom ? parseDateOnly(d.effectiveFrom) : null;
    if (effectiveFrom && !isMonthStart(effectiveFrom)) throw new ApiError(400, "The increment takes effect from the first day of a month");
    scores.calibration = {
      computedScore: computed, score: finalScore, scoreOverridden, scoreReason: scoreOverridden ? scoreReason : null,
      slabLabel: slab.label, rating: slab.rating, slabIncrementPct: slab.incrementPercent, incrementPct,
      incrementOverridden, incrementReason: incrementOverridden ? incrementReason : null,
      effectiveFrom: effectiveFrom ? isoDay(effectiveFrom) : null, byUserId: session.sub, at: new Date().toISOString(), rejectionNote: null,
    };
    await claimStatus(tx, loaded.appraisal, "CALIBRATION", { scoreJson: scoresJson(scores), finalRating: slab.rating, recommendedIncrementPct: incrementPct });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "APPRAISAL_CALIBRATED", entity: APPRAISAL_ENTITY, entityId: id,
      meta: { computedScore: computed, finalScore, scoreOverridden, scoreReason, slab: slab.label, rating: slab.rating, slabIncrementPct: slab.incrementPercent, incrementPct, incrementOverridden, incrementReason, effectiveFrom: scores.calibration.effectiveFrom },
    }, tx);
    return { status: "CALIBRATION", final: scores.calibration };
  });
}

async function submit(session: PerfSession, id: string) {
  return db.$transaction(async (tx) => {
    const loaded = await lockAppraisal(tx, session.companyId, id);
    const access = await appraisalAccess(session, loaded.appraisal.employeeId, tx);
    if (!access.calibrate) throw new ApiError(403, "You do not have permission to submit this appraisal");
    const updated = await submitAppraisal(tx, session, loaded);
    return { status: updated.status, approvalRequestId: updated.approvalRequestId };
  });
}

export const POST = handle<Ctx>(async (req, { params }) => {
  const session = await requireAuth([...ROLES]);
  const { id } = await params;
  const parsed = body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the review"));
  const d = parsed.data;
  switch (d.action) {
    case "self-review": return Response.json(await selfReview(session, id, d));
    case "manager-review": return Response.json(await managerReview(session, id, d));
    case "calibrate": return Response.json(await calibrate(session, id, d));
    case "submit": return Response.json(await submit(session, id));
  }
});
