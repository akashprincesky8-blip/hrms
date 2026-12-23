import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyUsers } from "@/lib/notify";
import { permissionScope } from "@/lib/permissions";
import { appraisalLabel, readSlabs } from "@/lib/performance";
import { APPRAISAL_ENTITY, calibratableWhere, goalSettableWhere, num, readScores } from "@/lib/handlers/appraisal";
import { ROLES, employeeName } from "../_lib/shared";

/**
 * Appraisal lists and launch.
 *
 * GET: `mine` (the viewer's own appraisals) and `team` (appraisals the viewer
 * reviews or sets goals for: reporting line, performance.review or
 * performance.goals.manage scope). Final ratings appear to the employee only
 * once approved; increment percentages are never listed here.
 *
 * POST: launch a cycle for employees in the caller's performance.calibrate
 * scope (all active employees who joined by the end of the period, or the
 * ids given). Employees who already have an appraisal in the cycle are skipped.
 */

export const GET = handle(async (req) => {
  const session = await requireAuth([...ROLES]);
  const [calibrate, review, goals] = await Promise.all([
    permissionScope(session, "performance.calibrate"), permissionScope(session, "performance.review"), permissionScope(session, "performance.goals.manage"),
  ]);
  if (calibrate === "NONE" && review === "NONE" && goals === "NONE") return jsonError("You do not have permission for this action", 403);
  const cycleId = new URL(req.url).searchParams.get("cycleId") || undefined;
  const cycles = await db.appraisalCycle.findMany({ where: { companyId: session.companyId, status: { not: "DRAFT" } }, orderBy: [{ periodFrom: "desc" }], take: 100 });
  const cycleById = new Map(cycles.map((c) => [c.id, c]));
  const cycleFilter: Prisma.AppraisalWhereInput = cycleId ? { cycleId } : { cycleId: { in: [...cycleById.keys()] } };

  const own = session.employeeId
    ? await db.appraisal.findMany({ where: { companyId: session.companyId, employeeId: session.employeeId, ...cycleFilter }, orderBy: { createdAt: "desc" }, take: 50 })
    : [];

  const teamEmployees = await db.employee.findMany({
    where: { AND: [{ companyId: session.companyId }, await goalSettableWhere(session)] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, managerId: true, designation: { select: { title: true } } },
    orderBy: { employeeCode: "asc" },
    take: 5000,
  });
  const teamById = new Map(teamEmployees.map((e) => [e.id, e]));
  const team = teamById.size
    ? await db.appraisal.findMany({ where: { companyId: session.companyId, employeeId: { in: [...teamById.keys()] }, ...cycleFilter }, orderBy: [{ createdAt: "desc" }], take: 1000 })
    : [];

  const cycleOf = (id: string | null) => {
    const cycle = id ? cycleById.get(id) : undefined;
    return cycle ? { id: cycle.id, name: cycle.name, status: cycle.status } : null;
  };
  const finalOf = (a: (typeof own)[number]) => {
    if (a.status !== "APPROVED") return null;
    const calibration = readScores(a.scoreJson).calibration;
    return calibration ? { label: calibration.slabLabel, rating: num(a.finalRating) } : null;
  };
  return Response.json({
    mine: own.filter((a) => cycleOf(a.cycleId)).map((a) => ({ id: a.id, status: a.status, statusLabel: appraisalLabel(a.status), cycle: cycleOf(a.cycleId), final: finalOf(a) })),
    team: team.filter((a) => cycleOf(a.cycleId)).map((a) => {
      const e = teamById.get(a.employeeId)!;
      const scores = readScores(a.scoreJson);
      return {
        id: a.id, status: a.status, statusLabel: appraisalLabel(a.status), cycle: cycleOf(a.cycleId),
        employee: { id: e.id, employeeCode: e.employeeCode, name: employeeName(e), designation: e.designation?.title ?? null, directReport: !!session.employeeId && e.managerId === session.employeeId },
        selfScore: a.submittedAt ? scores.self?.score ?? null : null,
        managerScore: scores.manager?.score ?? null,
        final: finalOf(a),
      };
    }),
    cycles: cycles.map((c) => ({ id: c.id, name: c.name, status: c.status, slabs: readSlabs(c.slabsJson).map(({ label, rating }) => ({ label, rating })) })),
    viewer: { canCalibrate: calibrate !== "NONE", canManageCycles: calibrate === "COMPANY", canReview: review !== "NONE", hasEmployee: !!session.employeeId },
  });
});

const launchBody = z.object({
  cycleId: z.string().min(1).max(64),
  employeeIds: z.array(z.string().min(1).max(64)).max(5000).optional(),
});

export const POST = handle(async (req) => {
  const session = await requireAuth([...ROLES]);
  if ((await permissionScope(session, "performance.calibrate")) === "NONE") return jsonError("You do not have permission for this action", 403);
  const parsed = launchBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Choose a cycle"));
  const { cycleId, employeeIds } = parsed.data;
  const scope = await calibratableWhere(session);

  const result = await db.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "AppraisalCycle" WHERE id = ${cycleId} AND "companyId" = ${session.companyId} FOR UPDATE`;
    if (!rows.length) throw new ApiError(404, "Appraisal cycle not found");
    const cycle = await tx.appraisalCycle.findUniqueOrThrow({ where: { id: cycleId } });
    if (!["DRAFT", "OPEN", "REVIEW"].includes(cycle.status)) throw new ApiError(409, "Appraisals can be launched until the cycle reaches calibration");
    const employees = await tx.employee.findMany({
      where: { AND: [
        { companyId: session.companyId, status: { not: "EXITED" }, dateOfLeaving: null, dateOfJoining: { lte: cycle.periodTo } },
        scope,
        ...(employeeIds ? [{ id: { in: employeeIds } }] : []),
      ] },
      select: { id: true, userId: true, manager: { select: { userId: true } } },
      take: 5000,
    });
    if (employeeIds && employees.length !== new Set(employeeIds).size) throw new ApiError(404, "Some employees were not found, have left, or are outside your scope");
    const existing = new Set((await tx.appraisal.findMany({ where: { companyId: session.companyId, cycleId, employeeId: { in: employees.map((e) => e.id) } }, select: { employeeId: true } })).map((a) => a.employeeId));
    const fresh = employees.filter((e) => !existing.has(e.id));
    const { count } = await tx.appraisal.createMany({
      data: fresh.map((e) => ({
        companyId: session.companyId, cycleId, employeeId: e.id, cycleName: cycle.name, periodFrom: cycle.periodFrom, periodTo: cycle.periodTo,
        managerUserId: e.manager?.userId ?? null, status: "GOAL_SETTING",
      })),
      skipDuplicates: true,
    });
    if (cycle.status !== "DRAFT") {
      await notifyUsers(tx, fresh.map((e) => e.userId).filter((id): id is string => !!id), { type: "PERFORMANCE", title: `Appraisal ${cycle.name} has started: set your goals`, link: "/performance" });
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISALS_LAUNCHED", entity: APPRAISAL_ENTITY, meta: { cycleId, launched: count, skipped: employees.length - count } }, tx);
    return { launched: count, skipped: employees.length - count };
  });
  return Response.json(result, { status: 201 });
});
