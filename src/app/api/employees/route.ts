import { teamScope } from "@/lib/workforce";
import { plantEmployeeFilter, plantIdsFor, scopedEmployeeWhere } from "@/lib/plant-scope";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { dateOnlySchema, parsePagination, paginationMeta } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { isPermission, requirePermission } from "@/lib/permissions";
import { createEmployeeTx } from "@/lib/employee-create";
import type { Prisma } from "@prisma/client";
import { LIFECYCLES, companyDay, isLifecycle, lifecycleMap, lifecycleWhere } from "@/lib/lifecycle";
import { bankAccountSchema, dateOfBirthCheck, ifscSchema, panSchema, skillCategorySchema, stripForManager, uanSchema } from "./_lib";

const EMPLOYEE_STATUSES = ["ACTIVE", "ON_LEAVE", "SUSPENDED", "EXITED"] as const;

function optionRows(companyId: string, scope: Prisma.EmployeeWhereInput) {
  return db.employee.findMany({
    where: { companyId, status: { not: "EXITED" }, AND: [scope] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true },
    orderBy: { employeeCode: "asc" },
    take: 20000,
  });
}

export const GET = handle(async (req: Request) => {
  const url = new URL(req.url);

  // ?view=options: every current employee as a pick-list entry (e.g. the
  // "reports to" picker), unpaginated and without pay or statutory fields.
  // Without ?for= it is the ADMIN/HR list (narrowed by plant access). With
  // ?for=<permission key> any staff role may ask: the list is the people that
  // permission covers for this user (scope + plant access), so a page can
  // offer exactly the employees its action will accept.
  if (url.searchParams.get("view") === "options") {
    const forKey = url.searchParams.get("for");
    if (forKey) {
      if (!isPermission(forKey)) return jsonError("for must be a permission key");
      const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
      const scope = await scopedEmployeeWhere(session, await requirePermission(session, forKey));
      return Response.json({ employees: await optionRows(session.companyId, scope) });
    }
    const session = await requireAuth(["ADMIN", "HR"]);
    // A user limited to plants picks only from those plants (ADMIN never is).
    return Response.json({ employees: await optionRows(session.companyId, await plantEmployeeFilter(session)) });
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
      { firstName: { contains: q } }, { lastName: { contains: q } },
      { employeeCode: { contains: q } }, { email: { contains: q } },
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
    return Response.json({ employees: withLifecycle.map((employee) => stripForManager(employee)), pagination: paginationOut });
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
  // Statutory applicability (HR/ADMIN only; defaults keep PF, EPS and PT applying).
  pfApplicable: z.boolean().optional(), epsEligible: z.boolean().optional(),
  higherPensionOpted: z.boolean().optional(), ptExempt: z.boolean().optional(),
  probationEndsOn: dateOnlySchema.optional(), confirmedOn: dateOnlySchema.optional(),
  createLogin: z.boolean().default(true),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid data"));
  const input = parsed.data;
  const warnings: string[] = [];
  if (input.dateOfBirth) {
    const check = dateOfBirthCheck(input.dateOfBirth, input.dateOfJoining, (await companyDay(session.companyId)).toISOString().slice(0, 10));
    if (check.error) return jsonError(check.error);
    if (check.warning) warnings.push(check.warning);
  }

  const temporaryPassword = input.createLogin ? `Np!${randomBytes(9).toString("base64url")}` : undefined;
  const passwordHash = temporaryPassword ? await bcrypt.hash(temporaryPassword, 12) : null;
  const plants = await plantIdsFor(session);
  // All checks, the login, status history, structure on hire and the audit
  // live in createEmployeeTx (shared with the recruitment offer conversion).
  const employee = await db.$transaction((tx) => createEmployeeTx(tx, { companyId: session.companyId, sub: session.sub, plants }, {
    ...input,
    dateOfJoining: parseDateOnly(input.dateOfJoining)!,
    dateOfBirth: input.dateOfBirth ? parseDateOnly(input.dateOfBirth) : null,
    probationEndsOn: input.probationEndsOn ? parseDateOnly(input.probationEndsOn) : null,
    confirmedOn: input.confirmedOn ? parseDateOnly(input.confirmedOn) : null,
    passwordHash,
  }));
  return Response.json({ employee, temporaryPassword, warnings }, { status: 201 });
});
