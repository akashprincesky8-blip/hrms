import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { parseDateOnly } from "@/lib/utils";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { ROLES, cycleBody, cycleView } from "../_lib/shared";

/**
 * Appraisal cycles. HR (performance.calibrate with company scope) creates and
 * edits them; everyone with any performance permission sees the cycles that
 * are no longer drafts, without the slab increment percentages.
 */

export const GET = handle(async () => {
  const session = await requireAuth([...ROLES]);
  const [calibrate, review, goals] = await Promise.all([
    permissionScope(session, "performance.calibrate"), permissionScope(session, "performance.review"), permissionScope(session, "performance.goals.manage"),
  ]);
  if (calibrate === "NONE" && review === "NONE" && goals === "NONE") return jsonError("You do not have permission for this action", 403);
  const showAll = calibrate !== "NONE";
  const cycles = await db.appraisalCycle.findMany({
    where: { companyId: session.companyId, ...(showAll ? {} : { status: { not: "DRAFT" } }) },
    orderBy: [{ periodFrom: "desc" }, { name: "asc" }],
    take: 200,
  });
  const counts = showAll ? await db.appraisal.groupBy({ by: ["cycleId", "status"], where: { companyId: session.companyId, cycleId: { in: cycles.map((c) => c.id) } }, _count: { _all: true } }) : [];
  return Response.json({
    cycles: cycles.map((cycle) => ({
      ...cycleView(cycle, { showIncrements: showAll }),
      ...(showAll ? { appraisals: Object.fromEntries(counts.filter((c) => c.cycleId === cycle.id).map((c) => [c.status, c._count._all])) } : {}),
    })),
    viewer: { canManage: calibrate === "COMPANY", canCalibrate: showAll },
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth([...ROLES]);
  await requirePermission(session, "performance.calibrate", "COMPANY");
  const parsed = cycleBody.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the cycle details"));
  const d = parsed.data;
  const periodFrom = parseDateOnly(d.periodFrom)!;
  const periodTo = parseDateOnly(d.periodTo)!;
  if (periodTo < periodFrom) return jsonError("The period must end on or after its start");
  const selfReviewDue = d.selfReviewDue ? parseDateOnly(d.selfReviewDue) : null;
  const managerReviewDue = d.managerReviewDue ? parseDateOnly(d.managerReviewDue) : null;
  if (selfReviewDue && managerReviewDue && managerReviewDue < selfReviewDue) return jsonError("The manager review is due on or after the self review");
  const cycle = await db.$transaction(async (tx) => {
    const created = await tx.appraisalCycle.create({
      data: {
        companyId: session.companyId, name: d.name, periodFrom, periodTo, selfReviewDue, managerReviewDue,
        weightageJson: d.weightage, slabsJson: d.slabs, createdById: session.sub,
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPRAISAL_CYCLE_CREATED", entity: "AppraisalCycle", entityId: created.id, meta: { name: d.name, weightage: d.weightage, slabs: d.slabs } }, tx);
    return created;
  });
  return Response.json({ cycle: cycleView(cycle, { showIncrements: true }) }, { status: 201 });
});
