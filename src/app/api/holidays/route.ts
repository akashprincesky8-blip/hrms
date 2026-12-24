import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { currentMonth, parseDateOnly } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";
import { writeAudit } from "@/lib/audit";
import { plantIdsFor } from "@/lib/plant-scope";
import { permissionScope, requirePermission, scopeAtLeast } from "@/lib/permissions";

/**
 * Holiday calendar — feeds the OT/late engines and the dashboard.
 * Company-wide holidays live in Holiday; a holiday for one plant only
 * (locationId) lives in PlantHoliday and applies to that plant's employees.
 * A plant holiday on a date that is already a company holiday is refused.
 * Adding, changing and deleting holidays needs org.manage (ADMIN/HR by default).
 */

type Session = Awaited<ReturnType<typeof requireAuth>>;

/** Plants whose holidays the session sees: null = all of the company's. */
async function visiblePlants(session: Session): Promise<string[] | null> {
  const access = await plantIdsFor(session);
  if (access) return access;
  // Holiday managers (org.manage; ADMIN/HR by default) see every plant's holidays.
  if (scopeAtLeast(await permissionScope(session, "org.manage"), "COMPANY")) return null;
  if (!session.employeeId) return [];
  const own = await db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { locationId: true } });
  return own?.locationId ? [own.locationId] : [];
}

/** The plant must be a location of this company that the session may manage. */
async function plantError(session: Session, locationId: string): Promise<string | null> {
  if ((await db.location.count({ where: { id: locationId, companyId: session.companyId } })) !== 1) return "The plant does not belong to this company";
  const access = await plantIdsFor(session);
  if (access && !access.includes(locationId)) return "You do not have access to that plant";
  return null;
}

const companyHolidayOn = (companyId: string, date: Date) => db.holiday.findUnique({ where: { companyId_date: { companyId, date } } });

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const yearParam = new URL(req.url).searchParams.get("year");
  const settings = await getCompanySettings(session.companyId);
  const year = yearParam ? Number(yearParam) : Number(currentMonth(new Date(), settings.timezone).slice(0, 4));
  if (Number.isNaN(year) || year < 2000 || year > 2100) return jsonError("Invalid year");

  const locationFilter = new URL(req.url).searchParams.get("locationId");
  const range = { gte: new Date(Date.UTC(year, 0, 1)), lte: new Date(Date.UTC(year, 11, 31, 23, 59, 59)) };
  const plants = await visiblePlants(session);
  const allowed = locationFilter ? (plants && !plants.includes(locationFilter) ? [] : [locationFilter]) : plants;
  const [company, plant] = await Promise.all([
    db.holiday.findMany({ where: { companyId: session.companyId, date: range }, orderBy: { date: "asc" }, take: 366 }),
    db.plantHoliday.findMany({
      where: { companyId: session.companyId, date: range, ...(allowed ? { locationId: { in: allowed } } : {}) },
      include: { location: { select: { id: true, name: true } } },
      orderBy: { date: "asc" },
      take: 2000,
    }),
  ]);
  const holidays = [
    ...company.map((h) => ({ ...h, locationId: null, location: null, scope: "COMPANY" as const })),
    ...plant.map((h) => ({ ...h, region: null, scope: "PLANT" as const })),
  ].sort((a, b) => a.date.getTime() - b.date.getTime() || a.scope.localeCompare(b.scope));
  return Response.json({ holidays, year });
});

const createSchema = z.object({
  name: z.string().min(1).max(120),
  date: dateOnlySchema,
  region: z.string().max(80).optional(),
  isPaid: z.boolean().default(true),
  // A plant of this company: the holiday applies to that plant only.
  locationId: z.string().min(1).nullable().optional(),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "org.manage", "COMPANY");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid holiday"));

  const d = parsed.data;
  const date = parseDateOnly(d.date)!;

  const existing = await companyHolidayOn(session.companyId, date);
  if (d.locationId) {
    const problem = await plantError(session, d.locationId);
    if (problem) return jsonError(problem, problem.startsWith("You") ? 403 : 400);
    if (existing) return jsonError("This date is already a company-wide holiday");
    if (await db.plantHoliday.findUnique({ where: { locationId_date: { locationId: d.locationId, date } } })) return jsonError("This plant already has a holiday on this date");
    const holiday = await db.$transaction(async (tx) => {
      const holiday = await tx.plantHoliday.create({ data: { companyId: session.companyId, locationId: d.locationId!, name: d.name, date, isPaid: d.isPaid } });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "PLANT_HOLIDAY_CREATED", entity: "PlantHoliday", entityId: holiday.id, meta: { date: d.date, locationId: d.locationId } }, tx);
      return holiday;
    });
    return Response.json({ holiday: { ...holiday, scope: "PLANT" } }, { status: 201 });
  }
  if (existing) return jsonError("A holiday already exists on this date");

  const holiday = await db.$transaction(async (tx) => {
    const holiday = await tx.holiday.create({
    data: {
      companyId: session.companyId,
      name: d.name,
      date,
      region: d.region,
      isPaid: d.isPaid,
    },
  });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOLIDAY_CREATED", entity: "Holiday", entityId: holiday.id, meta: { date: d.date } }, tx);
    return holiday;
  });
  return Response.json({ holiday }, { status: 201 });
});

const updateSchema = createSchema.extend({ id: z.string().min(1) });

/** Rename a holiday, move its date or switch paid/unpaid. */
export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "org.manage", "COMPANY");
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid holiday"));
  const d = parsed.data;
  const date = parseDateOnly(d.date)!;
  const existing = await db.holiday.findUnique({ where: { id: d.id } });
  if (!existing || existing.companyId !== session.companyId) {
    const plant = await db.plantHoliday.findFirst({ where: { id: d.id, companyId: session.companyId } });
    if (!plant) return jsonError("Holiday not found", 404);
    const locationId = d.locationId ?? plant.locationId;
    for (const id of new Set([plant.locationId, locationId])) {
      const problem = await plantError(session, id);
      if (problem) return jsonError(problem === "The plant does not belong to this company" ? problem : "Holiday not found", problem.startsWith("You") ? 404 : 400);
    }
    if (await companyHolidayOn(session.companyId, date)) return jsonError("This date is already a company-wide holiday");
    const clash = await db.plantHoliday.findUnique({ where: { locationId_date: { locationId, date } } });
    if (clash && clash.id !== plant.id) return jsonError("This plant already has a holiday on this date");
    const holiday = await db.$transaction(async (tx) => {
      const holiday = await tx.plantHoliday.update({ where: { id: plant.id }, data: { name: d.name, date, isPaid: d.isPaid, locationId } });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "PLANT_HOLIDAY_UPDATED", entity: "PlantHoliday", entityId: plant.id, meta: { date: d.date, locationId } }, tx);
      return holiday;
    });
    return Response.json({ holiday: { ...holiday, scope: "PLANT" } });
  }
  if (d.locationId) return jsonError("A company-wide holiday cannot be moved to one plant; delete it and add a plant holiday instead");
  const clash = await db.holiday.findUnique({ where: { companyId_date: { companyId: session.companyId, date } } });
  if (clash && clash.id !== d.id) return jsonError("A holiday already exists on this date");
  const holiday = await db.$transaction(async (tx) => {
    const holiday = await tx.holiday.update({ where: { id: d.id }, data: { name: d.name, date, region: d.region, isPaid: d.isPaid } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOLIDAY_UPDATED", entity: "Holiday", entityId: d.id, meta: { date: d.date } }, tx);
    return holiday;
  });
  return Response.json({ holiday });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth();
  await requirePermission(session, "org.manage", "COMPANY");
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Holiday id is required");

  const existing = await db.holiday.findUnique({ where: { id } });
  if (!existing || existing.companyId !== session.companyId) {
    const plant = await db.plantHoliday.findFirst({ where: { id, companyId: session.companyId } });
    if (!plant || (await plantError(session, plant.locationId))) return jsonError("Holiday not found", 404);
    await db.$transaction(async (tx) => {
      await tx.plantHoliday.delete({ where: { id: plant.id } });
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "PLANT_HOLIDAY_DELETED", entity: "PlantHoliday", entityId: plant.id, meta: { date: plant.date.toISOString().slice(0, 10), locationId: plant.locationId } }, tx);
    });
    return Response.json({ ok: true });
  }

  await db.$transaction(async (tx) => {
    await tx.holiday.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOLIDAY_DELETED", entity: "Holiday", entityId: id }, tx);
  });
  return Response.json({ ok: true });
});
