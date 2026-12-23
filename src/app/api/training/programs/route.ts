import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { checkProgramRefs, filterOptions, optionalAccess, programCreateSchema as createSchema, serializeProgram } from "../_lib";

/**
 * Programmes. Anyone with training.view sees active programmes; holders of
 * training.manage see all with assignment and certificate counts.
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  const manage = await optionalAccess(session, "training.manage");
  if (!manage) await requirePermission(session, "training.view", "OWN");
  const programs = await db.trainingProgram.findMany({
    where: { companyId: session.companyId, ...(manage ? {} : { isActive: true }) },
    orderBy: [{ isActive: "desc" }, { title: "asc" }],
  });
  const ids = programs.map((p) => p.id);
  const [assigned, certified, skills] = manage && ids.length ? await Promise.all([
    db.trainingAssignment.groupBy({ by: ["programId", "status"], where: { programId: { in: ids }, employee: manage.employees }, _count: { _all: true } }),
    db.trainingCertificate.groupBy({ by: ["programId"], where: { companyId: session.companyId, programId: { in: ids }, supersededAt: null, employee: manage.employees }, _count: { _all: true } }),
    db.skill.findMany({ where: { companyId: session.companyId }, select: { id: true, name: true, targetLevel: true }, orderBy: { name: "asc" } }),
  ]) : [[], [], await db.skill.findMany({ where: { companyId: session.companyId, id: { in: programs.map((p) => p.skillId).filter((v): v is string => !!v) } }, select: { id: true, name: true, targetLevel: true } })];
  const options = await filterOptions(session, await plantIdsFor(session));
  return Response.json({
    programs: programs.map((p) => ({
      ...serializeProgram(p),
      skill: skills.find((s) => s.id === p.skillId) ?? null,
      location: options.locations.find((l) => l.id === p.locationId) ?? null,
      ...(manage ? {
        counts: {
          open: assigned.filter((g) => g.programId === p.id && ["ASSIGNED", "FAILED", "ABSENT"].includes(g.status)).reduce((s, g) => s + g._count._all, 0),
          nominated: assigned.filter((g) => g.programId === p.id && g.status === "NOMINATED").reduce((s, g) => s + g._count._all, 0),
          certified: certified.find((g) => g.programId === p.id)?._count._all ?? 0,
        },
      } : {}),
    })),
    skills,
    locations: options.locations,
    viewer: { canManage: !!manage, canEditMaster: manage?.scope === "COMPANY" },
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  await requirePermission(session, "training.manage", "COMPANY");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the programme details"));
  const d = parsed.data;
  const refError = await checkProgramRefs(session.companyId, d);
  if (refError) return jsonError(refError, 404);
  const program = await db.$transaction(async (tx) => {
    const created = await tx.trainingProgram.create({
      data: {
        companyId: session.companyId, title: d.title, category: d.category, description: d.description ?? null, durationHrs: d.durationHrs,
        isMandatory: d.isMandatory, validityMonths: d.validityMonths ?? null, skillId: d.skillId ?? null, provider: d.provider ?? null,
        locationId: d.locationId ?? null, isActive: d.isActive,
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TRAINING_PROGRAM_CREATED", entity: "TrainingProgram", entityId: created.id, meta: { title: d.title, validityMonths: created.validityMonths, isMandatory: d.isMandatory } }, tx);
    return created;
  });
  return Response.json({ program: serializeProgram(program) }, { status: 201 });
});
