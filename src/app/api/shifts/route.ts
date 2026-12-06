import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";

/** Shift types + current roster in one payload. */
export const GET = handle(async () => {
  const session = await requireAuth();
  const shiftTypes = await db.shiftType.findMany({
    where: { companyId: session.companyId },
    include: { _count: { select: { assignments: true } } },
    orderBy: { startTime: "asc" },
  });

  const isApprover = ["ADMIN", "HR", "MANAGER"].includes(session.role);
  const assignments = await db.shiftAssignment.findMany({
    where: {
      ...(isApprover ? { employee: { companyId: session.companyId } } : { employeeId: session.employeeId ?? "" }),
      OR: [{ endDate: null }, { endDate: { gte: new Date() } }],
    },
    include: {
      employee: { select: { firstName: true, lastName: true, employeeCode: true } },
      shiftType: true,
    },
    orderBy: { startDate: "desc" },
    take: 200,
  });

  return Response.json({ shiftTypes, assignments, isApprover });
});

const createSchema = z.object({
  action: z.literal("create"),
  name: z.string().min(1),
  code: z.string().min(1),
  startTime: z.string().regex(/^\d{2}:\d{2}$/),
  endTime: z.string().regex(/^\d{2}:\d{2}$/),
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
  startDate: z.string(),
});

const bodySchema = z.union([createSchema, assignSchema]);

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid data");

  const d = parsed.data;
  if (d.action === "create") {
    const shiftType = await db.shiftType.create({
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
    return Response.json({ shiftType }, { status: 201 });
  }

  // action === "assign": close previous open assignment, create the new one
  await db.shiftAssignment.updateMany({
    where: { employeeId: d.employeeId, endDate: null },
    data: { endDate: new Date(d.startDate) },
  });
  const assignment = await db.shiftAssignment.create({
    data: {
      employeeId: d.employeeId,
      shiftTypeId: d.shiftTypeId,
      startDate: new Date(d.startDate),
    },
    include: { shiftType: true, employee: { select: { firstName: true, lastName: true } } },
  });
  return Response.json({ assignment }, { status: 201 });
});
