import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { currentMonth, parseDateOnly } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";
import { writeAudit } from "@/lib/audit";

/** Company holiday calendar — feeds the OT/late engines and the dashboard. */

export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const yearParam = new URL(req.url).searchParams.get("year");
  const settings = await getCompanySettings(session.companyId);
  const year = yearParam ? Number(yearParam) : Number(currentMonth(new Date(), settings.timezone).slice(0, 4));
  if (Number.isNaN(year) || year < 2000 || year > 2100) return jsonError("Invalid year");

  const holidays = await db.holiday.findMany({
    where: {
      companyId: session.companyId,
      date: { gte: new Date(Date.UTC(year, 0, 1)), lte: new Date(Date.UTC(year, 11, 31, 23, 59, 59)) },
    },
    orderBy: { date: "asc" },
    take: 366,
  });
  return Response.json({ holidays, year });
});

const createSchema = z.object({
  name: z.string().min(1).max(120),
  date: dateOnlySchema,
  region: z.string().max(80).optional(),
  isPaid: z.boolean().default(true),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid holiday"));

  const d = parsed.data;
  const date = parseDateOnly(d.date)!;

  const existing = await db.holiday.findUnique({
    where: { companyId_date: { companyId: session.companyId, date } },
  });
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
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid holiday"));
  const d = parsed.data;
  const existing = await db.holiday.findUnique({ where: { id: d.id } });
  if (!existing || existing.companyId !== session.companyId) return jsonError("Holiday not found", 404);
  const date = parseDateOnly(d.date)!;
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
  const session = await requireAuth(["ADMIN", "HR"]);
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Holiday id is required");

  const existing = await db.holiday.findUnique({ where: { id } });
  if (!existing || existing.companyId !== session.companyId) {
    return jsonError("Holiday not found", 404);
  }

  await db.$transaction(async (tx) => {
    await tx.holiday.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "HOLIDAY_DELETED", entity: "Holiday", entityId: id }, tx);
  });
  return Response.json({ ok: true });
});
