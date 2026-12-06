import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_req, ctx) => {
  await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const { id } = await ctx.params;
  const employee = await db.employee.findUnique({
    where: { id },
    include: {
      department: true,
      designation: true,
      location: true,
      manager: { select: { firstName: true, lastName: true } },
      defaultShift: true,
      user: { select: { role: true, email: true } },
      salary: { include: { structure: true } },
    },
  });
  if (!employee) return jsonError("Employee not found", 404);
  return Response.json({ employee });
});

const updateSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  phone: z.string().optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  dateOfBirth: z.string().optional(),
  departmentId: z.string().nullable().optional(),
  designationId: z.string().nullable().optional(),
  locationId: z.string().nullable().optional(),
  managerId: z.string().nullable().optional(),
  defaultShiftId: z.string().nullable().optional(),
  employmentType: z.enum(["PERMANENT", "CONTRACT", "INTERN", "TRAINEE"]).optional(),
  status: z.enum(["ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"]).optional(),
  baseSalary: z.number().nonnegative().optional(),
  bankName: z.string().optional(),
  bankAccount: z.string().optional(),
  bankIfsc: z.string().optional(),
  panNumber: z.string().optional(),
  uanNumber: z.string().optional(),
  pfNumber: z.string().optional(),
  esiNumber: z.string().optional(),
});

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { id } = await ctx.params;
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Invalid data");

  const d = parsed.data;
  const existing = await db.employee.findUnique({
    where: { id, companyId: session.companyId },
    include: { user: true },
  });
  if (!existing) return jsonError("Employee not found", 404);

  const employee = await db.employee.update({
    where: { id },
    data: {
      ...d,
      dateOfBirth: d.dateOfBirth ? new Date(d.dateOfBirth) : undefined,
    },
  });

  // Keep the login in sync with employment status: exiting deactivates,
  // re-activating restores it (HR can flip status back from the UI).
  if (existing.userId && d.status && d.status !== existing.status) {
    await db.user.update({
      where: { id: existing.userId },
      data: { isActive: d.status !== "EXITED" },
    });
  }

  return Response.json({ employee });
});

export const DELETE = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN"]);
  const { id } = await ctx.params;

  const employee = await db.employee.findUnique({
    where: { id, companyId: session.companyId },
    include: { user: true },
  });
  if (!employee) return jsonError("Employee not found", 404);
  if (employee.status === "EXITED") return jsonError("This employee has already exited");

  /**
   * Soft exit — never hard-delete: attendance, leave, payroll and OT history
   * must survive for statutory compliance. Deactivate the login as well.
   */
  const [updated] = await db.$transaction([
    db.employee.update({
      where: { id },
      data: { status: "EXITED" },
    }),
    ...(employee.userId
      ? [db.user.update({ where: { id: employee.userId }, data: { isActive: false } })]
      : []),
  ]);

  return Response.json({ employee: updated });
});
