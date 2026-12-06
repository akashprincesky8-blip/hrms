import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";

export const GET = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const url = new URL(req.url);
  const q = url.searchParams.get("q")?.trim();
  const departmentId = url.searchParams.get("departmentId") || undefined;
  const status = url.searchParams.get("status") || undefined;

  const employees = await db.employee.findMany({
    where: {
      companyId: session.companyId,
      ...(q
        ? {
            OR: [
              { firstName: { contains: q, mode: "insensitive" } },
              { lastName: { contains: q, mode: "insensitive" } },
              { employeeCode: { contains: q, mode: "insensitive" } },
              { email: { contains: q, mode: "insensitive" } },
            ],
          }
        : {}),
      ...(departmentId ? { departmentId } : {}),
      ...(status ? { status: status as never } : {}),
    },
    include: {
      department: true,
      designation: true,
      location: true,
      defaultShift: true,
      user: { select: { role: true, email: true } },
    },
    orderBy: { employeeCode: "asc" },
  });

  return Response.json({ employees });
});

/** Accepts "YYYY-MM-DD" and rejects garbage before it reaches Prisma (which would 500). */
const isoDate = z
  .string()
  .refine((s) => !Number.isNaN(new Date(s).getTime()), { message: "Invalid date" });

const createSchema = z.object({
  firstName: z.string().min(1),
  lastName: z.string().min(1),
  email: z.string().email(),
  phone: z.string().optional(),
  employeeCode: z.string().min(1),
  dateOfJoining: isoDate,
  dateOfBirth: isoDate.optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  departmentId: z.string().optional(),
  designationId: z.string().optional(),
  locationId: z.string().optional(),
  managerId: z.string().optional(),
  defaultShiftId: z.string().optional(),
  employmentType: z.enum(["PERMANENT", "CONTRACT", "INTERN", "TRAINEE"]).default("PERMANENT"),
  baseSalary: z.number().nonnegative().default(0),
  bankName: z.string().optional(),
  bankAccount: z.string().optional(),
  bankIfsc: z.string().optional(),
  panNumber: z.string().optional(),
  uanNumber: z.string().optional(),
  pfNumber: z.string().optional(),
  esiNumber: z.string().optional(),
  createLogin: z.boolean().default(true),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message || "Invalid data");

  const d = parsed.data;
  const email = d.email.toLowerCase();

  const clash = await db.employee.findFirst({
    where: { companyId: session.companyId, OR: [{ email }, { employeeCode: d.employeeCode }] },
  });
  if (clash) return jsonError("An employee with this email or code already exists");

  const employee = await db.employee.create({
    data: {
      companyId: session.companyId,
      employeeCode: d.employeeCode,
      firstName: d.firstName,
      lastName: d.lastName,
      email,
      phone: d.phone,
      gender: d.gender,
      dateOfBirth: d.dateOfBirth ? new Date(d.dateOfBirth) : null,
      dateOfJoining: new Date(d.dateOfJoining),
      departmentId: d.departmentId || null,
      designationId: d.designationId || null,
      locationId: d.locationId || null,
      managerId: d.managerId || null,
      defaultShiftId: d.defaultShiftId || null,
      employmentType: d.employmentType,
      baseSalary: d.baseSalary,
      bankName: d.bankName,
      bankAccount: d.bankAccount,
      bankIfsc: d.bankIfsc,
      panNumber: d.panNumber,
      uanNumber: d.uanNumber,
      pfNumber: d.pfNumber,
      esiNumber: d.esiNumber,
    },
  });

  if (d.createLogin) {
    const passwordHash = await bcrypt.hash("NupurHR@123", 10);
    const user = await db.user.create({
      data: {
        email,
        passwordHash,
        role: "EMPLOYEE",
        companyId: session.companyId,
      },
    });
    await db.employee.update({ where: { id: employee.id }, data: { userId: user.id } });
  }

  return Response.json({ employee }, { status: 201 });
});
