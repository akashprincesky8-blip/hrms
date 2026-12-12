import { teamScope } from "@/lib/workforce";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError } from "@/lib/api";
import { parsePagination, paginationMeta, dateOnlySchema } from "@/lib/validation";
import { addCalendarDays, dateOnlyInTimeZone, parseDateOnly } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";
import { shiftWindow } from "@/lib/rules";
import { writeAudit } from "@/lib/audit";

/** Shift types + current roster in one payload. */
export const GET = handle(async (req: Request) => {
  const session = await requireAuth();
  const shiftTypes = await db.shiftType.findMany({
    where: { companyId: session.companyId },
    include: { _count: { select: { assignments: true } } },
    orderBy: { startTime: "asc" },
  });

  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const canManage = ["ADMIN", "HR"].includes(session.role);
  const settings = await getCompanySettings(session.companyId);
  const today = dateOnlyInTimeZone(new Date(), settings.timezone);
  const page = parsePagination(new URL(req.url), {defaultPageSize:200,maxPageSize:500});
  if (!page) return jsonError("Invalid page or pageSize");
  const where = {
      ...(isApprover ? { employee: { companyId: session.companyId, AND: teamScope(session) } } : { employeeId: session.employeeId ?? "" }),
      OR: [{ endDate: null }, { endDate: { gte: today } }],
    };
  const total = await db.shiftAssignment.count({where});
  const assignments = await db.shiftAssignment.findMany({
    where,
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      shiftType: true,
    },
    orderBy: [{ startDate: "desc" }, {id:"asc"}], skip: page.skip, take: page.take,
  });

  return Response.json({ shiftTypes, assignments, isApprover, canManage, ...paginationMeta(total,page.page,page.pageSize) });
});

const createSchema = z.object({
  action: z.literal("create"),
  name: z.string().min(1),
  code: z.string().min(1),
  startTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM 24-hour format"),
  endTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Use HH:MM 24-hour format"),
  graceMinutes: z.number().int().min(0).default(10),
  breakMinutes: z.number().int().min(0).default(60),
  isNightShift: z.boolean().default(false),
  workingDays: z.number().int().min(1).max(7).default(6),
  color: z.string().default("#4F46E5"),
});

const assignSchema = z.object({
  action: z.literal("assign"),
  employeeId: z.string().min(1),
  shiftTypeId: z.string().min(1),
  startDate: dateOnlySchema,
});

const bodySchema = z.union([createSchema, assignSchema]);

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid data");

  const d = parsed.data;
  if (d.action === "create") {
    if (d.startTime === d.endTime || !shiftWindow(d.startTime, d.endTime, d.breakMinutes).scheduledMinutes) return jsonError("Shift length must exceed its unpaid break");
    const shiftType = await db.$transaction(async (tx) => {
    const shiftType = await tx.shiftType.create({
      data: {
        companyId: session.companyId,
        name: d.name,
        code: d.code.toUpperCase(),
        startTime: d.startTime,
        endTime: d.endTime,
        graceMinutes: d.graceMinutes,
        breakMinutes: d.breakMinutes,
        isNightShift: d.isNightShift,
        workingDays: d.workingDays,
        color: d.color,
      },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_CREATED", entity: "ShiftType", entityId: shiftType.id, meta: { code: shiftType.code } }, tx);
    return shiftType;
  });
    return Response.json({ shiftType }, { status: 201 });
  }

  // action === "assign": both employee and shift must belong to this company.
  const [employee, shift] = await Promise.all([
    db.employee.findFirst({ where: { id: d.employeeId, companyId: session.companyId }, select: { id: true } }),
    db.shiftType.findFirst({ where: { id: d.shiftTypeId, companyId: session.companyId }, select: { id: true } }),
  ]);
  if (!employee || !shift) return jsonError("Employee or shift not found", 404);
  const startDate = parseDateOnly(d.startDate)!;
  const settings = await getCompanySettings(session.companyId);
  if (startDate < dateOnlyInTimeZone(new Date(), settings.timezone)) {
    return jsonError("Backdated shift assignments are not supported; preserve historical payroll records", 409);
  }
  const assignment = await db.$transaction(async (tx) => {
    // Serialize assignments for one employee so concurrent requests cannot
    // both create overlapping roster entries.
    await tx.$queryRaw`SELECT id FROM "Employee" WHERE id = ${d.employeeId} AND "companyId" = ${session.companyId} FOR UPDATE`;
    const rows = await tx.shiftAssignment.findMany({
      where: { employeeId: d.employeeId, employee: { companyId: session.companyId, AND: teamScope(session) }, OR: [{ endDate: null }, { endDate: { gte: startDate } }] },
      orderBy: { startDate: "asc" },
    });
    if (rows.some((row) => row.startDate >= startDate) || rows.length > 1) {
      throw new ApiError(409, "A shift assignment already exists on or after this date; choose a later date");
    }
    if (rows.length === 1) {
      await tx.shiftAssignment.update({ where: { id: rows[0].id }, data: { endDate: addCalendarDays(startDate, -1) } });
    }
    const created = await tx.shiftAssignment.create({
      data: { employeeId: d.employeeId, shiftTypeId: d.shiftTypeId, startDate },
      include: { shiftType: true, employee: { select: { firstName: true, lastName: true } } },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SHIFT_ASSIGNED", entity: "ShiftAssignment", entityId: created.id, meta: { employeeId: d.employeeId, shiftTypeId: d.shiftTypeId } }, tx);
    return created;
  });
  return Response.json({ assignment }, { status: 201 });
});
