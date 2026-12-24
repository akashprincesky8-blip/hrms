import { teamScope } from "@/lib/workforce";
import { plantEmployeeFilter } from "@/lib/plant-scope";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { dateOnlySchema, parsePagination, paginationMeta } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { writeAudit } from "@/lib/audit";
import { assignStructureOnHire } from "@/lib/salary";
import type { Prisma } from "@prisma/client";
import { LIFECYCLES, isLifecycle, lifecycleMap, lifecycleWhere, recordStatusChange } from "@/lib/lifecycle";
import { assertUniqueIdentity, assertValidManager, bankAccountSchema, ifscSchema, panSchema, sensitiveFieldsSet, skillCategorySchema, uanSchema } from "./_lib";

const EMPLOYEE_STATUSES = ["ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"] as const;

export const GET = handle(async (req: Request) => {
  const url = new URL(req.url);

  // ?view=options: every current employee as a pick-list entry (e.g. the
  // "reports to" picker), unpaginated and without pay or statutory fields.
  if (url.searchParams.get("view") === "options") {
    const session = await requireAuth(["ADMIN", "HR"]);
    // A user limited to plants picks only from those plants (ADMIN never is).
    const employees = await db.employee.findMany({
      where: { companyId: session.companyId, status: { not: "EXITED" }, AND: [await plantEmployeeFilter(session)] },
      select: { id: true, employeeCode: true, firstName: true, lastName: true },
      orderBy: { employeeCode: "asc" },
      take: 20000,
    });
    return Response.json({ employees });
  }

  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const q = url.searchParams.get("q")?.trim();
  const departmentId = url.searchParams.get("departmentId") || undefined;
  const statusParam = url.searchParams.get("status") || undefined;
  // No status = current staff (everyone except EXITED); status=ALL includes exited people.
  if (statusParam && statusParam !== "ALL" && !EMPLOYEE_STATUSES.includes(statusParam as (typeof EMPLOYEE_STATUSES)[number])) {
    return jsonError("status must be one of ACTIVE, ON_LEAVE, SUSPENDED, EXITED, ALL");
  }
  // ?lifecycle=Notice etc. (see src/lib/lifecycle.ts); it replaces the
  // default "current staff" filter, since some lifecycles are exited people.
  const lifecycleParam = url.searchParams.get("lifecycle") || undefined;
  if (lifecycleParam && !isLifecycle(lifecycleParam)) return jsonError(`lifecycle must be one of ${LIFECYCLES.join(", ")}`);
  const statusWhere: Prisma.EmployeeWhereInput = !statusParam ? (lifecycleParam ? {} : { status: { not: "EXITED" } })
    : statusParam === "ALL" ? {} : { status: statusParam as (typeof EMPLOYEE_STATUSES)[number] };
  const pagination = parsePagination(url, { defaultPageSize: 100, maxPageSize: 200 });
  if (!pagination) return jsonError("page and pageSize must be positive integers (pageSize ≤ 200)");
  // Team and plant limits intersect: a manager limited to plants sees only
  // the part of their team at those plants.
  const where: Prisma.EmployeeWhereInput = {
    AND: [teamScope(session), await plantEmployeeFilter(session)],
    companyId: session.companyId,
    ...(q ? { OR: [
      { firstName: { contains: q, mode: "insensitive" } }, { lastName: { contains: q, mode: "insensitive" } },
      { employeeCode: { contains: q, mode: "insensitive" } }, { email: { contains: q, mode: "insensitive" } },
    ] } : {}),
    ...(departmentId ? { departmentId } : {}), ...statusWhere,
  };
  if (lifecycleParam && isLifecycle(lifecycleParam)) (where.AND as Prisma.EmployeeWhereInput[]).push(lifecycleWhere(lifecycleParam));
  const [employees, total] = await Promise.all([
    db.employee.findMany({
      where,
      include: {
        department: true, designation: true, location: true, defaultShift: true,
        user: { select: { role: true, email: true, isActive: true, mustChangePassword: true } },
      },
      orderBy: { employeeCode: "asc" },
      skip: pagination.skip, take: pagination.take,
    }),
    db.employee.count({ where }),
  ]);
  const paginationOut = paginationMeta(total, pagination.page, pagination.pageSize);
  const lifecycles = await lifecycleMap(db, employees);
  const withLifecycle = employees.map((employee) => ({ ...employee, lifecycle: lifecycles.get(employee.id) ?? "Live" }));
  if (session.role === "MANAGER") {
    const safeEmployees = withLifecycle.map((employee) => {
      const { baseSalary: _baseSalary, bankName: _bankName, bankAccount: _bankAccount, bankIfsc: _bankIfsc,
        panNumber: _panNumber, uanNumber: _uanNumber, pfNumber: _pfNumber, esiNumber: _esiNumber, ...safe } = employee;
      void [_baseSalary, _bankName, _bankAccount, _bankIfsc, _panNumber, _uanNumber, _pfNumber, _esiNumber];
      return {...safe,location:employee.location ? {id:employee.location.id,name:employee.location.name}:null};
    });
    return Response.json({ employees: safeEmployees, pagination: paginationOut });
  }
  return Response.json({ employees: withLifecycle, pagination: paginationOut });
});

const createSchema = z.object({
  firstName: z.string().min(1).max(80), lastName: z.string().min(1).max(80), email: z.string().email(),
  phone: z.string().max(30).optional(), employeeCode: z.string().trim().min(1).max(30).transform((code) => code.toUpperCase()), // terminal and PIN lookups are upper-case
  dateOfJoining: dateOnlySchema, dateOfBirth: dateOnlySchema.optional(), gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  departmentId: z.string().optional(), designationId: z.string().optional(), locationId: z.string().optional(),
  managerId: z.string().optional(), defaultShiftId: z.string().optional(),
  employmentType: z.enum(["PERMANENT", "CONTRACT", "INTERN", "TRAINEE"]).default("PERMANENT"),
  baseSalary: z.number().nonnegative().default(0), bankName: z.string().max(100).optional(),
  bankAccount: bankAccountSchema.optional(), bankIfsc: ifscSchema.optional(), panNumber: panSchema.optional(),
  uanNumber: uanSchema.optional(), pfNumber: z.string().max(30).optional(), esiNumber: z.string().max(30).optional(),
  noticePeriodDays: z.number().int().min(0).max(365).optional(),
  // Minimum-wage skill category; null or absent = not classified yet.
  skillCategory: skillCategorySchema.nullable().optional(),
  salaryStructureId: z.string().min(1).optional(),
  probationEndsOn: dateOnlySchema.optional(), confirmedOn: dateOnlySchema.optional(),
  createLogin: z.boolean().default(true),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid data"));
  const input = parsed.data;
  const email = input.email.toLowerCase();
  if ((input.probationEndsOn && input.probationEndsOn < input.dateOfJoining) || (input.confirmedOn && input.confirmedOn < input.dateOfJoining)) {
    return jsonError("Probation end and confirmation date cannot be before the date of joining");
  }

  const clash = await db.employee.findFirst({
    where: { companyId: session.companyId, OR: [{ email }, { employeeCode: input.employeeCode }] },
  });
  if (clash) return jsonError("An employee with this email or code already exists", 409);

  const references = [
    input.departmentId ? db.department.count({ where: { id: input.departmentId, companyId: session.companyId } }) : Promise.resolve(1),
    input.designationId ? db.designation.count({ where: { id: input.designationId, companyId: session.companyId } }) : Promise.resolve(1),
    input.locationId ? db.location.count({ where: { id: input.locationId, companyId: session.companyId } }) : Promise.resolve(1),
    input.managerId ? db.employee.count({ where: { id: input.managerId, companyId: session.companyId } }) : Promise.resolve(1),
    input.defaultShiftId ? db.shiftType.count({ where: { id: input.defaultShiftId, companyId: session.companyId } }) : Promise.resolve(1),
  ];
  if ((await Promise.all(references)).some((count) => count !== 1)) return jsonError("One or more selected organization values were not found", 404);
  if (input.managerId) await assertValidManager(db, session.companyId, null, input.managerId);
  await assertUniqueIdentity(db, session.companyId, null, input);

  const temporaryPassword = input.createLogin ? `Np!${randomBytes(9).toString("base64url")}` : undefined;
  const passwordHash = temporaryPassword ? await bcrypt.hash(temporaryPassword, 12) : undefined;
  const employee = await db.$transaction(async (tx) => {
    const user = passwordHash ? await tx.user.create({
      data: { email, passwordHash, role: "EMPLOYEE", companyId: session.companyId, mustChangePassword: true },
    }) : null;
    const employee = await tx.employee.create({
      data: {
        companyId: session.companyId, employeeCode: input.employeeCode, firstName: input.firstName, lastName: input.lastName,
        email, phone: input.phone, gender: input.gender, dateOfBirth: input.dateOfBirth ? parseDateOnly(input.dateOfBirth) : null,
        dateOfJoining: parseDateOnly(input.dateOfJoining)!, departmentId: input.departmentId || null,
        designationId: input.designationId || null, locationId: input.locationId || null, managerId: input.managerId || null,
        defaultShiftId: input.defaultShiftId || null, employmentType: input.employmentType, baseSalary: input.baseSalary,
        bankName: input.bankName, bankAccount: input.bankAccount, bankIfsc: input.bankIfsc, panNumber: input.panNumber,
        uanNumber: input.uanNumber, pfNumber: input.pfNumber, esiNumber: input.esiNumber, userId: user?.id,
        noticePeriodDays: input.noticePeriodDays ?? null, skillCategory: input.skillCategory ?? null,
        probationEndsOn: input.probationEndsOn ? parseDateOnly(input.probationEndsOn) : null,
        confirmedOn: input.confirmedOn ? parseDateOnly(input.confirmedOn) : null,
      },
    });
    await recordStatusChange(tx, { companyId: session.companyId, employeeId: employee.id, fromStatus: null, toStatus: employee.status,
      effectiveOn: employee.dateOfJoining, reason: "Joined", changedById: session.sub, lifecycle: "Live" });
    // Chosen structure, else the company default; none = payroll keeps using baseSalary.
    await assignStructureOnHire(tx, { companyId: session.companyId, employeeId: employee.id, structureId: input.salaryStructureId ?? null,
      basic: input.baseSalary, effectiveFrom: employee.dateOfJoining, actorUserId: session.sub });
    // Identity and org placement only; pay and statutory numbers are named, never stored.
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_CREATED", entity: "Employee", entityId: employee.id, meta: {
      employeeCode: employee.employeeCode, name: `${employee.firstName} ${employee.lastName}`, email,
      dateOfJoining: input.dateOfJoining, employmentType: employee.employmentType,
      departmentId: employee.departmentId, designationId: employee.designationId, locationId: employee.locationId,
      managerId: employee.managerId, defaultShiftId: employee.defaultShiftId, skillCategory: employee.skillCategory, login: !!user,
      sensitiveFieldsSet: sensitiveFieldsSet(input),
    } }, tx);
    return employee;
  });
  return Response.json({ employee, temporaryPassword }, { status: 201 });
});
