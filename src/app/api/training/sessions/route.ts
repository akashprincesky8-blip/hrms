import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { getCompanySettings } from "@/lib/attendance";
import { requirePermission } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { dateOnlySchema } from "@/lib/validation";
import { addCalendarDays, parseDateOnly } from "@/lib/utils";
import { managedPlantIds, SESSION_STATUSES, sessionWhere } from "@/lib/training";
import { filterOptions, optionalAccess, seatCounts, serializeSession, sessionFields, toInstant, trainingClock } from "../_lib";

const createSchema = z.object({
  ...sessionFields,
  locationId: sessionFields.locationId.optional(),
  venue: sessionFields.venue.optional(),
  trainer: sessionFields.trainer.optional(),
});

/**
 * Sessions (calendar/list). Everyone with training.view sees the sessions of
 * their plants (and plant-less ones) from `from` (default: 60 days back) to
 * `to`, with seats left and their own booking.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const manage = await optionalAccess(session, "training.manage");
  if (!manage) await requirePermission(session, "training.view", "OWN");
  const url = new URL(req.url);
  const from = url.searchParams.get("from") || "";
  const to = url.searchParams.get("to") || "";
  const status = url.searchParams.get("status") || "";
  const programId = url.searchParams.get("programId") || "";
  const locationId = url.searchParams.get("locationId") || "";
  for (const [label, v] of [["from", from], ["to", to]] as const) if (v && !dateOnlySchema.safeParse(v).success) return jsonError(`${label} must be a date (YYYY-MM-DD)`);
  if (status && !(SESSION_STATUSES as readonly string[]).includes(status)) return jsonError(`status must be one of ${SESSION_STATUSES.join(", ")}`);
  const { today } = await trainingClock(session.companyId);
  const start = from ? parseDateOnly(from)! : addCalendarDays(today, -60);
  const where: Prisma.TrainingSessionWhereInput = {
    AND: [
      await sessionWhere(session),
      { endsAt: { gte: start } },
      ...(to ? [{ startsAt: { lt: addCalendarDays(parseDateOnly(to)!, 1) } }] : []),
      ...(status ? [{ status }] : []),
      ...(programId ? [{ programId }] : []),
      ...(locationId ? [{ locationId }] : []),
    ],
  };
  const rows = await db.trainingSession.findMany({ where, orderBy: { startsAt: "asc" }, take: 500 });
  const [seats, programs, mine] = await Promise.all([
    seatCounts(rows.map((r) => r.id)),
    db.trainingProgram.findMany({ where: { companyId: session.companyId, id: { in: [...new Set(rows.map((r) => r.programId))] } }, select: { id: true, title: true } }),
    session.employeeId && rows.length
      ? db.trainingAssignment.findMany({ where: { employeeId: session.employeeId, sessionId: { in: rows.map((r) => r.id) } }, select: { id: true, sessionId: true, status: true } })
      : Promise.resolve([]),
  ]);
  const options = await filterOptions(session, await plantIdsFor(session));
  const tz = (await getCompanySettings(session.companyId)).timezone;
  return Response.json({
    sessions: rows.map((s) => ({
      ...serializeSession(s, { seatsTaken: seats.get(s.id) ?? 0, program: programs.find((p) => p.id === s.programId) ?? null, location: options.locations.find((l) => l.id === s.locationId) ?? null }),
      mine: mine.find((m) => m.sessionId === s.id) ?? null,
    })),
    locations: options.locations,
    timezone: tz,
    viewer: { canManage: !!manage },
  });
});

/** Schedule a session (training.manage). A plant-limited user schedules only at their plants. */
export const POST = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "training.manage", "PLANT");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the session details"));
  const d = parsed.data;
  const program = await db.trainingProgram.findFirst({ where: { id: d.programId, companyId: session.companyId } });
  if (!program) return jsonError("Programme not found", 404);
  if (!program.isActive) return jsonError("This programme is inactive", 409);
  const locationId = d.locationId ?? program.locationId ?? null;
  if (program.locationId && locationId !== program.locationId) return jsonError("This programme is for another plant", 409);
  if (locationId && !(await db.location.findFirst({ where: { id: locationId, companyId: session.companyId }, select: { id: true } }))) return jsonError("Plant not found", 404);
  const plants = await managedPlantIds(session, scope);
  if (plants && (!locationId || !plants.includes(locationId))) return jsonError("Choose one of your plants for this session", 403);
  const tz = (await getCompanySettings(session.companyId)).timezone;
  const startsAt = toInstant(d.startsAt, tz);
  const endsAt = toInstant(d.endsAt, tz);
  if (!startsAt || !endsAt) return jsonError("Check the session start and end");
  if (endsAt <= startsAt) return jsonError("The session must end after it starts");
  const created = await db.$transaction(async (tx) => {
    const row = await tx.trainingSession.create({
      data: { companyId: session.companyId, programId: program.id, locationId, startsAt, endsAt, venue: d.venue ?? null, trainer: d.trainer ?? null, capacity: d.capacity, createdById: session.sub },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "TRAINING_SESSION_CREATED", entity: "TrainingSession", entityId: row.id, meta: { programId: program.id, locationId, startsAt: startsAt.toISOString(), capacity: d.capacity } }, tx);
    return row;
  });
  return Response.json({ session: serializeSession(created, { seatsTaken: 0 }) }, { status: 201 });
});
