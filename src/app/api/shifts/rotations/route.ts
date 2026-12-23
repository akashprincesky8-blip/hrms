import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { writeAudit } from "@/lib/audit";
import { isRangeInLockedPayroll } from "@/lib/attendance";
import { cycleDaysOf, parsePattern, patternShapeError, type PatternStep } from "@/lib/shift-rotation";
import { assertPlant, companyTodayFor, rosterEmployeeWhere, shiftFitsPlant, type Session } from "../_lib";

/** Shift rotations (repeating patterns). ADMIN/HR manage; managers can read. */

export const GET = handle(async () => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  await requirePermission(session, "shifts.view");
  const plants = await plantIdsFor(session);
  const visible = await rosterEmployeeWhere(session);
  const rotations = await db.shiftRotation.findMany({
    where: { companyId: session.companyId, ...(plants ? { OR: [{ locationId: null }, { locationId: { in: plants } }] } : {}) },
    include: {
      assignments: {
        where: { employee: visible },
        include: { employee: { select: { id: true, firstName: true, lastName: true, employeeCode: true } } },
        orderBy: [{ startDate: "desc" }],
        take: 500,
      },
    },
    orderBy: { name: "asc" },
  });
  return Response.json({ rotations: rotations.map((r) => ({ ...r, pattern: parsePattern(r.patternJson) })), canManage: ["ADMIN", "HR"].includes(session.role) });
});

const stepSchema = z.object({ shiftTypeId: z.string().min(1).nullable(), days: z.number().int().min(1).max(366) });
const createSchema = z.object({
  name: z.string().trim().min(1).max(80),
  locationId: z.string().min(1).nullable().optional(),
  pattern: z.array(stepSchema).min(1).max(60),
  isActive: z.boolean().default(true),
});
const updateSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(80).optional(),
  locationId: z.string().min(1).nullable().optional(),
  pattern: z.array(stepSchema).min(1).max(60).optional(),
  isActive: z.boolean().optional(),
});

/** Pattern shape plus shift ownership: same company and, for a plant rotation, that plant or company-wide. */
async function validatePattern(session: Session, pattern: PatternStep[], locationId: string | null) {
  const shape = patternShapeError(pattern);
  if (shape) throw new ApiError(400, shape);
  const ids = [...new Set(pattern.map((s) => s.shiftTypeId).filter((id): id is string => !!id))];
  const shifts = await db.shiftType.findMany({ where: { id: { in: ids }, companyId: session.companyId }, select: { id: true, name: true, locationId: true } });
  if (shifts.length !== ids.length) throw new ApiError(400, "Every shift in the pattern must be a shift type of this company");
  const misplaced = shifts.find((s) => !shiftFitsPlant(s, locationId));
  if (misplaced) throw new ApiError(400, `${misplaced.name} belongs to another plant; use a shift of this plant or a company-wide shift`);
}

const asJson = (pattern: PatternStep[]) => pattern.map((s) => ({ shiftTypeId: s.shiftTypeId, days: s.days })) as unknown as Prisma.InputJsonArray;

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid rotation"));
  const d = parsed.data;
  await assertPlant(session, d.locationId);
  await validatePattern(session, d.pattern, d.locationId ?? null);
  const rotation = await db.$transaction(async (tx) => {
    const created = await tx.shiftRotation.create({
      data: { companyId: session.companyId, name: d.name, locationId: d.locationId ?? null, patternJson: asJson(d.pattern), cycleDays: cycleDaysOf(d.pattern), isActive: d.isActive },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ROTATION_CREATED", entity: "ShiftRotation", entityId: created.id, meta: { name: d.name, cycleDays: created.cycleDays } }, tx);
    return created;
  });
  return Response.json({ rotation: { ...rotation, pattern: parsePattern(rotation.patternJson) } }, { status: 201 });
});

async function ownRotation(session: Session, id: string) {
  const rotation = await db.shiftRotation.findFirst({ where: { id, companyId: session.companyId }, include: { assignments: { include: { employee: { select: { locationId: true, firstName: true } } } } } });
  if (!rotation) throw new ApiError(404, "Rotation not found");
  const plants = await plantIdsFor(session);
  if (plants && rotation.locationId && !plants.includes(rotation.locationId)) throw new ApiError(404, "Rotation not found");
  return rotation;
}

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid rotation"));
  const d = parsed.data;
  const current = await ownRotation(session, d.id);
  const locationId = d.locationId !== undefined ? d.locationId : current.locationId;
  const pattern = d.pattern ?? parsePattern(current.patternJson);
  if (d.locationId !== undefined) await assertPlant(session, d.locationId);
  if (d.pattern || d.locationId !== undefined) await validatePattern(session, pattern, locationId);
  if (locationId && current.assignments.some((a) => a.employee.locationId !== locationId)) {
    throw new ApiError(409, "Some assigned employees are at another plant; end their assignments before moving the rotation");
  }
  const patternChanged = !!d.pattern && JSON.stringify(asJson(d.pattern)) !== JSON.stringify(asJson(parsePattern(current.patternJson)));
  if (patternChanged) {
    // Days already processed by payroll must keep the pattern they were paid on.
    const { today } = await companyTodayFor(session.companyId);
    for (const a of current.assignments) {
      if (a.startDate > today) continue;
      const end = a.endDate && a.endDate < today ? a.endDate : today;
      if (await isRangeInLockedPayroll(session.companyId, a.startDate, end)) {
        throw new ApiError(409, "This rotation was followed in a payroll month that is already processed, so its pattern cannot change. Create a new rotation and move employees to it from a future date.");
      }
    }
  }
  const rotation = await db.$transaction(async (tx) => {
    const updated = await tx.shiftRotation.update({
      where: { id: current.id },
      data: {
        ...(d.name ? { name: d.name } : {}),
        ...(d.locationId !== undefined ? { locationId: d.locationId } : {}),
        ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        ...(d.pattern ? { patternJson: asJson(d.pattern), cycleDays: cycleDaysOf(d.pattern) } : {}),
      },
    });
    await writeAudit({
      companyId: session.companyId, userId: session.sub, action: "SHIFT_ROTATION_UPDATED", entity: "ShiftRotation", entityId: current.id,
      meta: { before: { name: current.name, locationId: current.locationId, isActive: current.isActive, pattern: current.patternJson }, after: { name: updated.name, locationId: updated.locationId, isActive: updated.isActive, pattern: updated.patternJson } },
    }, tx);
    return updated;
  });
  return Response.json({ rotation: { ...rotation, pattern: parsePattern(rotation.patternJson) } });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  await requirePermission(session, "shifts.manage", "PLANT");
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Rotation id is required");
  const rotation = await ownRotation(session, id);
  if (rotation.assignments.length) return jsonError("This rotation has employee assignments; remove or end them, or deactivate the rotation instead", 409);
  await db.$transaction(async (tx) => {
    await tx.shiftRotation.delete({ where: { id: rotation.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ROTATION_DELETED", entity: "ShiftRotation", entityId: rotation.id, meta: { name: rotation.name } }, tx);
  });
  return Response.json({ ok: true });
});
