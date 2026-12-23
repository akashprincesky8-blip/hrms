import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyEmployee, notifyUsers } from "@/lib/notify";
import { parseDateOnly } from "@/lib/utils";
import { MAX_GOALS, goalSheetProblem } from "@/lib/performance";
import { APPRAISAL_ENTITY, appraisalAccess, appraisalLink, canSee, claimStatus, loadAppraisal, lockAppraisal, readScores, scoresJson } from "@/lib/handlers/appraisal";
import { ROLES, goalView, optionalDate } from "../_lib/shared";

/**
 * Goal sheets (one per appraisal).
 *
 * GET ?appraisalId=  the sheet, for anyone who may see the appraisal.
 * PUT                replace the sheet: the employee while GOAL_SETTING
 *                    (performance.goals.manage), or the manager side
 *                    (goals.manage beyond OWN, or a reviewer) while
 *                    GOAL_SETTING / GOALS_SUBMITTED. Drafts may be partial;
 *                    weightages must total 100 to submit or approve.
 * POST action        submit (employee or manager side) | approve | return
 *                    (reviewer: reporting line or performance.review scope).
 * Goals change only while the cycle is OPEN or in REVIEW.
 */

const GOAL_PHASES = ["OPEN", "REVIEW"];

export const GET = handle(async (req) => {
  const session = await requireAuth([...ROLES]);
  const appraisalId = new URL(req.url).searchParams.get("appraisalId");
  if (!appraisalId) return jsonError("appraisalId is required");
  const { appraisal, goals } = await loadAppraisal(db, session.companyId, appraisalId);
  const access = await appraisalAccess(session, appraisal.employeeId);
  if (!canSee(access)) return jsonError("Appraisal not found", 404);
  const showManager = access.review || access.calibrate || access.teamGoals || appraisal.status === "APPROVED";
  const showSelf = access.isSelf || !!appraisal.submittedAt;
  return Response.json({ goals: goals.map((goal) => goalView(goal, { showManager, showSelf })), status: appraisal.status });
});

const sheetBody = z.object({
  appraisalId: z.string().min(1).max(64),
  goals: z.array(z.object({
    id: z.string().min(1).max(64).nullable().optional(),
    title: z.string().trim().min(2, "Each goal needs a title").max(200),
    kra: z.string().trim().max(200).nullable().optional(),
    target: z.string().trim().max(1000).nullable().optional(),
    weightage: z.number().int("Goal weightage must be a whole number").min(0).max(100),
    dueDate: optionalDate,
  })).max(MAX_GOALS, `At most ${MAX_GOALS} goals`),
});

export const PUT = handle(async (req) => {
  const session = await requireAuth([...ROLES]);
  const parsed = sheetBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the goals"));
  const d = parsed.data;
  const goals = await db.$transaction(async (tx) => {
    const { appraisal, cycle, goals: current } = await lockAppraisal(tx, session.companyId, d.appraisalId);
    const access = await appraisalAccess(session, appraisal.employeeId, tx);
    if (!canSee(access)) throw new ApiError(404, "Appraisal not found");
    const allowed = (access.ownGoals && appraisal.status === "GOAL_SETTING") || (access.teamGoals && ["GOAL_SETTING", "GOALS_SUBMITTED"].includes(appraisal.status));
    if (!allowed) throw new ApiError(access.ownGoals || access.teamGoals ? 409 : 403, access.ownGoals || access.teamGoals ? "The goal sheet cannot be changed at this stage" : "You cannot set goals for this employee");
    if (!GOAL_PHASES.includes(cycle.status)) throw new ApiError(409, "Goals can be set while the cycle is open or in review");
    const currentIds = new Set(current.map((g) => g.id));
    for (const goal of d.goals) if (goal.id && !currentIds.has(goal.id)) throw new ApiError(400, "A goal does not belong to this appraisal");
    const keep = new Set(d.goals.map((g) => g.id).filter((id): id is string => !!id));
    await tx.goal.deleteMany({ where: { appraisalId: appraisal.id, companyId: session.companyId, id: { notIn: [...keep] } } });
    for (const goal of d.goals) {
      const data = { title: goal.title, kra: goal.kra || null, target: goal.target || null, weightage: goal.weightage, dueDate: goal.dueDate ? parseDateOnly(goal.dueDate) : null };
      if (goal.id) await tx.goal.update({ where: { id: goal.id }, data });
      else await tx.goal.create({ data: { ...data, companyId: session.companyId, cycleId: cycle.id, appraisalId: appraisal.id, employeeId: appraisal.employeeId, status: "DRAFT" } });
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_GOALS_SAVED", entity: APPRAISAL_ENTITY, entityId: appraisal.id, meta: { goals: d.goals.length, total: d.goals.reduce((s, g) => s + g.weightage, 0) } }, tx);
    return tx.goal.findMany({ where: { appraisalId: appraisal.id, companyId: session.companyId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
  });
  return Response.json({ goals: goals.map((goal) => goalView(goal, { showManager: false })) });
});

const actionBody = z.object({
  appraisalId: z.string().min(1).max(64),
  action: z.enum(["submit", "approve", "return"]),
  note: z.string().trim().max(1000).nullable().optional(),
});

export const POST = handle(async (req) => {
  const session = await requireAuth([...ROLES]);
  const parsed = actionBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose an action"));
  const d = parsed.data;
  const status = await db.$transaction(async (tx) => {
    const loaded = await lockAppraisal(tx, session.companyId, d.appraisalId);
    const { appraisal, cycle, goals } = loaded;
    const access = await appraisalAccess(session, appraisal.employeeId, tx);
    if (!canSee(access)) throw new ApiError(404, "Appraisal not found");
    if (!GOAL_PHASES.includes(cycle.status)) throw new ApiError(409, "Goal sheets are handled while the cycle is open or in review");
    const sheet = goalSheetProblem(goals);
    const scores = readScores(appraisal.scoreJson);
    const audit = (action: string, meta: Record<string, unknown> = {}) =>
      writeAudit({ companyId: session.companyId, userId: session.sub, action, entity: APPRAISAL_ENTITY, entityId: appraisal.id, meta }, tx);

    if (d.action === "submit") {
      if (!access.ownGoals && !access.teamGoals) throw new ApiError(403, "You cannot submit goals for this employee");
      if (appraisal.status !== "GOAL_SETTING") throw new ApiError(409, "The goal sheet was already submitted");
      if (sheet) throw new ApiError(400, sheet);
      await claimStatus(tx, appraisal, "GOAL_SETTING", { status: "GOALS_SUBMITTED" });
      await audit("APPRAISAL_GOALS_SUBMITTED");
      if (access.isSelf && appraisal.managerUserId) await notifyUsers(tx, [appraisal.managerUserId], { type: "PERFORMANCE", title: "A goal sheet is waiting for your approval", link: appraisalLink(appraisal.id) });
      return "GOALS_SUBMITTED";
    }
    if (!access.review) throw new ApiError(403, "Only the reviewer approves or returns a goal sheet");
    if (d.action === "approve") {
      if (!["GOAL_SETTING", "GOALS_SUBMITTED"].includes(appraisal.status)) throw new ApiError(409, "The goal sheet is not waiting for approval");
      if (sheet) throw new ApiError(400, sheet);
      scores.goalsNote = null;
      await claimStatus(tx, appraisal, appraisal.status, { status: "GOALS_APPROVED", scoreJson: scoresJson(scores) });
      await tx.goal.updateMany({ where: { appraisalId: appraisal.id, companyId: session.companyId }, data: { status: "APPROVED" } });
      await audit("APPRAISAL_GOALS_APPROVED", { goals: goals.length });
      await notifyEmployee(tx, session.companyId, appraisal.employeeId, { type: "PERFORMANCE", title: `Your goals for ${cycle.name} are approved`, link: appraisalLink(appraisal.id) });
      return "GOALS_APPROVED";
    }
    if (appraisal.status !== "GOALS_SUBMITTED") throw new ApiError(409, "Only a submitted goal sheet can be returned");
    const note = d.note?.trim();
    if (!note || note.length < 5) throw new ApiError(400, "Say what to change (at least 5 characters)");
    scores.goalsNote = note;
    await claimStatus(tx, appraisal, "GOALS_SUBMITTED", { status: "GOAL_SETTING", scoreJson: scoresJson(scores) });
    await audit("APPRAISAL_GOALS_RETURNED", { note });
    await notifyEmployee(tx, session.companyId, appraisal.employeeId, { type: "PERFORMANCE", title: `Your goals for ${cycle.name} need changes`, body: note.slice(0, 200), link: appraisalLink(appraisal.id) });
    return "GOAL_SETTING";
  });
  return Response.json({ status });
});
