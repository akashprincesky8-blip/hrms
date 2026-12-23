import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { getCompanySettings } from "@/lib/attendance";
import { requirePermission } from "@/lib/permissions";
import { notifyEmployee } from "@/lib/notify";
import { managedPlantIds, SEAT_STATUSES, sessionWhere, TRAINING_LINK } from "@/lib/training";
import { employeeSelect, optionalAccess, seatCounts, serializeAssignment, serializeEmployee, serializeSession, sessionFields, toInstant } from "../../_lib";

type Ctx = { params: Promise<{ id: string }> };

/** Session with its roster: everyone booked, narrowed to the employees the viewer may see. */
export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth();
  const manage = await optionalAccess(session, "training.manage");
  const view = manage ?? await optionalAccess(session, "training.view");
  if (!view) await requirePermission(session, "training.view", "OWN");
  const { id } = await ctx.params;
  const row = await db.trainingSession.findFirst({ where: { AND: [{ id }, await sessionWhere(session)] } });
  if (!row) return jsonError("Training session not found", 404);
  const program = await db.trainingProgram.findFirst({ where: { id: row.programId, companyId: session.companyId }, select: { id: true, title: true, validityMonths: true, skillId: true } });
  const roster = await db.trainingAssignment.findMany({
    where: { sessionId: id, status: { in: SEAT_STATUSES }, employee: view!.employees },
    include: { employee: { select: employeeSelect } },
    orderBy: { employee: { employeeCode: "asc" } },
  });
  const seats = await seatCounts([id]);
  return Response.json({
    session: serializeSession(row, { seatsTaken: seats.get(id) ?? 0, program }),
    roster: roster.map((a) => ({ ...serializeAssignment(a), employee: serializeEmployee(a.employee) })),
    timezone: (await getCompanySettings(session.companyId)).timezone,
    viewer: { canManage: !!manage },
  });
});

const editSchema = z.object({
  action: z.literal("edit"),
  startsAt: sessionFields.startsAt.optional(),
  endsAt: sessionFields.endsAt.optional(),
  venue: sessionFields.venue.optional(),
  trainer: sessionFields.trainer.optional(),
  capacity: sessionFields.capacity.optional(),
});
const patchSchema = z.discriminatedUnion("action", [
  editSchema,
  z.object({ action: z.literal("cancel"), reason: z.string().trim().min(2).max(500) }),
  z.object({ action: z.literal("complete") }),
]);

/**
 * Edit, cancel or complete a session. Cancelling releases every seat that
 * has no result yet: those assignments stay open, unscheduled, and their
 * employees are told.
 */
export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "training.manage", "PLANT");
  const { id } = await ctx.params;
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the session details"));
  const d = parsed.data;
  const existing = await db.trainingSession.findFirst({ where: { id, companyId: session.companyId } });
  if (!existing) return jsonError("Training session not found", 404);
  const plants = await managedPlantIds(session, scope);
  if (plants && (!existing.locationId || !plants.includes(existing.locationId))) return jsonError("This session is at a plant you do not manage", 403);
  if (existing.status !== "SCHEDULED") return jsonError("This session is already closed", 409);
  const tz = (await getCompanySettings(session.companyId)).timezone;

  const updated = await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "TrainingSession" WHERE id = ${id} FOR UPDATE`;
    if (d.action === "edit") {
      const startsAt = d.startsAt ? toInstant(d.startsAt, tz) : existing.startsAt;
      const endsAt = d.endsAt ? toInstant(d.endsAt, tz) : existing.endsAt;
      if (!startsAt || !endsAt) throw new ApiError(400, "Check the session start and end");
      if (endsAt <= startsAt) throw new ApiError(400, "The session must end after it starts");
      if (d.capacity != null) {
        const taken = await tx.trainingAssignment.count({ where: { sessionId: id, status: { in: SEAT_STATUSES } } });
        if (d.capacity < taken) throw new ApiError(409, `${taken} seats are already taken`);
      }
      const row = await tx.trainingSession.update({ where: { id }, data: { startsAt, endsAt, venue: d.venue !== undefined ? d.venue : undefined, trainer: d.trainer !== undefined ? d.trainer : undefined, capacity: d.capacity } });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TRAINING_SESSION_UPDATED", entity: "TrainingSession", entityId: id, meta: { startsAt: startsAt.toISOString(), endsAt: endsAt.toISOString(), capacity: row.capacity } }, tx);
      return row;
    }
    if (d.action === "cancel") {
      const released = await tx.trainingAssignment.findMany({ where: { sessionId: id, status: { in: ["NOMINATED", "ASSIGNED"] }, attended: null }, select: { id: true, employeeId: true } });
      await tx.trainingAssignment.updateMany({ where: { id: { in: released.map((r) => r.id) } }, data: { sessionId: null } });
      const row = await tx.trainingSession.update({ where: { id }, data: { status: "CANCELLED" } });
      const program = await tx.trainingProgram.findUnique({ where: { id: existing.programId }, select: { title: true } });
      for (const r of released) {
        await notifyEmployee(tx, session.companyId, r.employeeId, { type: "TRAINING", title: `Training session cancelled: ${program?.title ?? "Training"}`.slice(0, 190), body: d.reason, link: TRAINING_LINK });
      }
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TRAINING_SESSION_CANCELLED", entity: "TrainingSession", entityId: id, meta: { reason: d.reason, released: released.length } }, tx);
      return row;
    }
    const row = await tx.trainingSession.update({ where: { id }, data: { status: "COMPLETED" } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TRAINING_SESSION_COMPLETED", entity: "TrainingSession", entityId: id }, tx);
    return row;
  });
  return Response.json({ session: serializeSession(updated) });
});
