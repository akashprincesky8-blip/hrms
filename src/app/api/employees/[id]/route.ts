import { teamScope } from "@/lib/workforce";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { monthStart, currentMonth, dateOnlyInTimeZone, parseDateOnly } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const { id } = await ctx.params;
  const employee = await db.employee.findFirst({
    where: { id, companyId: session.companyId, AND: teamScope(session) },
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
  if (session.role === "MANAGER") {
    const { baseSalary: _baseSalary, bankName: _bankName, bankAccount: _bankAccount, bankIfsc: _bankIfsc,
      panNumber: _panNumber, uanNumber: _uanNumber, pfNumber: _pfNumber, esiNumber: _esiNumber,
      salary: _salary, ...safeEmployee } = employee;
    void [_baseSalary, _bankName, _bankAccount, _bankIfsc, _panNumber, _uanNumber, _pfNumber, _esiNumber, _salary];
    return Response.json({ employee: {...safeEmployee, location:employee.location ? {id:employee.location.id,name:employee.location.name}:null} });
  }
  return Response.json({ employee });
});

const updateSchema = z.object({
  firstName: z.string().min(1).optional(),
  lastName: z.string().min(1).optional(),
  phone: z.string().optional(),
  gender: z.enum(["MALE", "FEMALE", "OTHER"]).optional(),
  dateOfBirth: dateOnlySchema.optional(),
  dateOfLeaving: dateOnlySchema.nullable().optional(),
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
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the employee details"));

  const d = parsed.data;
  const existing = await db.employee.findUnique({
    where: { id, companyId: session.companyId },
    include: { user: true },
  });
  if (!existing) return jsonError("Employee not found", 404);

  // HR may not change administrators' records, nor their own pay, bank or
  // employment status: those need a second person (an administrator).
  if (session.role !== "ADMIN") {
    if (existing.user?.role === "ADMIN") return jsonError("Only an administrator can change an administrator's employee record", 403);
    const own = existing.userId === session.sub || existing.id === session.employeeId;
    // The edit form resends every field, so only a real change counts.
    const current: Record<string, string | null> = {
      baseSalary: String(Number(existing.baseSalary)),
      bankName: existing.bankName ?? "", bankAccount: existing.bankAccount ?? "", bankIfsc: existing.bankIfsc ?? "",
      status: existing.status,
      dateOfLeaving: existing.dateOfLeaving ? existing.dateOfLeaving.toISOString().slice(0, 10) : null,
    };
    const sensitive = ["baseSalary", "bankName", "bankAccount", "bankIfsc", "status", "dateOfLeaving"] as const;
    const changed = (field: (typeof sensitive)[number]) => {
      const value = d[field];
      if (value === undefined) return false;
      const next = value === null ? null : field === "baseSalary" ? String(Number(value)) : String(value);
      return next !== current[field];
    };
    if (own && sensitive.some(changed)) {
      return jsonError("Your own salary, bank details and employment status must be changed by an administrator", 403);
    }
  }

  // Referenced org records must belong to this company — otherwise HR could
  // attach another tenant's department/shift/manager by guessing its id.
  if (d.managerId === id) return jsonError("An employee cannot report to themselves");
  const [departmentCount, designationCount, locationCount, managerCount, shiftCount] = await Promise.all([
    d.departmentId ? db.department.count({ where: { id: d.departmentId, companyId: session.companyId } }) : Promise.resolve(1),
    d.designationId ? db.designation.count({ where: { id: d.designationId, companyId: session.companyId } }) : Promise.resolve(1),
    d.locationId ? db.location.count({ where: { id: d.locationId, companyId: session.companyId } }) : Promise.resolve(1),
    d.managerId ? db.employee.count({ where: { id: d.managerId, companyId: session.companyId } }) : Promise.resolve(1),
    d.defaultShiftId ? db.shiftType.count({ where: { id: d.defaultShiftId, companyId: session.companyId } }) : Promise.resolve(1),
  ]);
  if (!departmentCount || !designationCount || !locationCount || !managerCount || !shiftCount) {
    return jsonError("Referenced department, designation, location, manager, or shift does not belong to this company", 400);
  }

  const employee = await db.$transaction(async (tx) => {
    if (d.baseSalary !== undefined) {
      await tx.$queryRaw`SELECT id FROM "Employee" WHERE id=${id} FOR UPDATE`;
      const previous = await tx.employee.findUniqueOrThrow({ where: { id }, include: { salary: true } });
      const oldBasic = previous.salary?.basicAmount ?? previous.baseSalary;
      if (Number(oldBasic) !== d.baseSalary) {
        const month = currentMonth(new Date(), (await getCompanySettings(session.companyId, tx)).timezone);
        const start = monthStart(month);
        const baseline = previous.salary?.effectiveFrom ?? previous.dateOfJoining;
        if (previous.salary && baseline > start && baseline > previous.dateOfJoining) throw new ApiError(409, "Review the scheduled salary revision first");
        const effectiveFrom = baseline > start ? baseline : start;
        if (baseline < start) await tx.salaryRevision.upsert({
          where: { employeeId_effectiveFrom: { employeeId: id, effectiveFrom: baseline } }, update: {},
          create: { employeeId: id, effectiveFrom: baseline, basicAmount: oldBasic, changedBy: session.sub },
        });
        await tx.salaryRevision.upsert({ where: { employeeId_effectiveFrom: { employeeId: id, effectiveFrom } },
          create: { employeeId: id, effectiveFrom, basicAmount: d.baseSalary, changedBy: session.sub },
          update: { basicAmount: d.baseSalary, changedBy: session.sub },
        });
        if (previous.salary) await tx.employeeSalary.update({ where: { employeeId: id }, data: { basicAmount: d.baseSalary } });
        await tx.auditLog.create({data: { companyId: session.companyId, userId: session.sub, action: "BASIC_REVISED", entity: "Employee", entityId: id,
          metaJson: { before: String(oldBasic), after: d.baseSalary, effectiveFrom: effectiveFrom.toISOString() } }});
      }
    }
    const employee = await tx.employee.update({
    where: { id },
    data: {
      ...d,
      dateOfBirth: d.dateOfBirth ? parseDateOnly(d.dateOfBirth) : undefined,
      dateOfLeaving: d.dateOfLeaving === null ? null : d.dateOfLeaving ? parseDateOnly(d.dateOfLeaving) : (d.status === "EXITED" && existing.status !== "EXITED" ? dateOnlyInTimeZone(new Date(), (await getCompanySettings(session.companyId)).timezone) : d.status && d.status !== "EXITED" && existing.status === "EXITED" ? null : undefined),
    },
  });

  // Keep the login in sync with employment status: exiting deactivates and
  // revokes sessions; only a return from EXITED restores the login. Moving
  // between other statuses never re-enables a login an admin switched off.
  if (existing.userId && d.status && d.status !== existing.status) {
    const exiting = d.status === "EXITED";
    const returning = existing.status === "EXITED";
    if (exiting && existing.user?.role === "ADMIN" && existing.user.isActive) {
      const admins = await tx.user.count({ where: { companyId: session.companyId, role: "ADMIN", isActive: true } });
      if (admins <= 1) throw new ApiError(400, "At least one active administrator is required");
    }
    if (exiting || returning) {
      await tx.user.update({
        where: { id: existing.userId },
        data: exiting ? { isActive: false, tokenVersion: { increment: 1 } } : { isActive: true },
      });
    }
  }

    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_UPDATED", entity: "Employee", entityId: id, metaJson: { fields: Object.keys(d) } } });
    return employee;
  });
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
  if (employee.userId === session.sub || employee.id === session.employeeId) return jsonError("You cannot exit your own record; ask another administrator", 403);
  if (employee.user?.role === "ADMIN" && employee.user.isActive) {
    const admins = await db.user.count({ where: { companyId: session.companyId, role: "ADMIN", isActive: true } });
    if (admins <= 1) return jsonError("At least one active administrator is required");
  }

  /**
   * Soft exit — never hard-delete: attendance, leave, payroll and OT history
   * must survive for statutory compliance. Deactivate the login as well.
   */
  const settings = await getCompanySettings(session.companyId);
  const updated = await db.$transaction(async (tx) => {
    const updated = await tx.employee.update({ where: { id }, data: { status: "EXITED", dateOfLeaving: dateOnlyInTimeZone(new Date(), settings.timezone) } });
    if (employee.userId) await tx.user.update({ where: { id: employee.userId }, data: { isActive: false, tokenVersion: { increment: 1 } } });
    await tx.auditLog.create({ data: { companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_EXITED", entity: "Employee", entityId: id } });
    return updated;
  });
  return Response.json({ employee: updated });
});
