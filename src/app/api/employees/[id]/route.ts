import { teamScope } from "@/lib/workforce";
import { plantEmployeeFilter, plantIdsFor, scopedEmployeeWhere } from "@/lib/plant-scope";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { monthStart, currentMonth, parseDateOnly } from "@/lib/utils";
import { getCompanySettings } from "@/lib/attendance";
import { writeAudit } from "@/lib/audit";
import type { Prisma } from "@prisma/client";
import { applyExitCleanup } from "@/lib/handlers/separation";
import { applyExitEffects, assertExitAllowed, assertNoOpenSeparation, companyDay, exitEmployee, lastWorkingDay, lifecycleMap, noticeShortfallDays, recordStatusChange } from "@/lib/lifecycle";
import { assertUniqueIdentity, assertValidManager, auditChanges, bankAccountSchema, dateOfBirthCheck, ifscSchema, panSchema, skillCategorySchema, stripForManager, uanSchema } from "../_lib";
import { lockKey } from "@/lib/db-lock";

type Ctx = { params: Promise<{ id: string }> };

export const GET = handle<Ctx>(async (_req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER"]);
  const { id } = await ctx.params;
  // Plant-limited users only see employees of their plants (ADMIN: all).
  const plant = await plantEmployeeFilter(session);
  const employee = await db.employee.findFirst({
    where: { id, companyId: session.companyId, AND: [teamScope(session), plant] },
    include: {
      department: true,
      designation: true,
      location: true,
      manager: { select: { firstName: true, lastName: true } },
      defaultShift: true,
      user: { select: { role: true, email: true } },
      salary: { include: { structure: true } },
      statusHistory: { orderBy: [{ effectiveOn: "desc" }, { createdAt: "desc" }], take: 100 },
      separations: {
        orderBy: { createdAt: "desc" },
        select: { id: true, type: true, stage: true, reason: true, requestedOn: true, noticeDays: true, noticeStart: true,
          expectedLastDay: true, actualLastDay: true, noticeWaivedDays: true, absentSince: true, approvalRequestId: true, createdAt: true },
      },
    },
  });
  if (!employee) return jsonError("Employee not found", 404);
  const lifecycle = (await lifecycleMap(db, [employee])).get(employee.id);
  // Lifecycle detail: each separation with its notice shortfall.
  const separations = employee.separations.map((s) => ({ ...s,
    noticeShortfallDays: noticeShortfallDays({ noticeStart: s.noticeStart, noticeDays: s.noticeDays, waived: s.noticeWaivedDays, actualLastDay: s.actualLastDay }) }));
  if (session.role === "MANAGER") {
    // Managers see the stage of a separation, not HR's written reason.
    return Response.json({ employee: { ...stripForManager(employee), lifecycle, separations: separations.map(({ reason: _reason, ...rest }) => { void _reason; return rest; }) } });
  }
  return Response.json({ employee: { ...employee, lifecycle, separations } });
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
  bankAccount: bankAccountSchema.optional(),
  bankIfsc: ifscSchema.optional(),
  panNumber: panSchema.optional(),
  uanNumber: uanSchema.optional(),
  pfNumber: z.string().optional(),
  esiNumber: z.string().optional(),
  // Contractual notice period; null = not recorded (HR then enters it per separation).
  noticePeriodDays: z.number().int().min(0).max(365).nullable().optional(),
  probationEndsOn: dateOnlySchema.nullable().optional(),
  confirmedOn: dateOnlySchema.nullable().optional(),
  // Minimum-wage skill category; null clears it.
  skillCategory: skillCategorySchema.nullable().optional(),
  // Statutory applicability (HR/ADMIN only; audited like every other field).
  pfApplicable: z.boolean().optional(),
  epsEligible: z.boolean().optional(),
  higherPensionOpted: z.boolean().optional(),
  ptExempt: z.boolean().optional(),
});

const isoDay = (date: Date) => date.toISOString().slice(0, 10);

/** A settlement still under review or awaiting payment is tied to the current leaving date. */
async function openSettlements(client: Pick<Prisma.TransactionClient, "exitCase">, employeeId: string) {
  return client.exitCase.count({ where: { employeeId, status: { in: ["PENDING", "APPROVED"] } } });
}

export const PATCH = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const { id } = await ctx.params;
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the employee details"));

  const d = parsed.data;
  const existing = await db.employee.findUnique({
    where: { id, companyId: session.companyId, AND: await plantEmployeeFilter(session) },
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
      noticePeriodDays: existing.noticePeriodDays == null ? null : String(existing.noticePeriodDays),
      pfApplicable: String(existing.pfApplicable), epsEligible: String(existing.epsEligible),
      higherPensionOpted: String(existing.higherPensionOpted), ptExempt: String(existing.ptExempt),
    };
    // The notice period decides a notice recovery and the statutory flags
    // decide deductions, so they are as sensitive as pay.
    const sensitive = ["baseSalary", "bankName", "bankAccount", "bankIfsc", "status", "dateOfLeaving", "noticePeriodDays",
      "pfApplicable", "epsEligible", "higherPensionOpted", "ptExempt"] as const;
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

  // Exit and rehire are the same decision as DELETE (administrators only),
  // and so is moving the leaving date that a settlement is calculated from.
  const statusChange = d.status !== undefined && d.status !== existing.status;
  const exiting = statusChange && d.status === "EXITED";
  const rehiring = statusChange && existing.status === "EXITED";
  const leavingChange = !exiting && !rehiring && d.dateOfLeaving !== undefined
    && (d.dateOfLeaving ?? null) !== (existing.dateOfLeaving ? isoDay(existing.dateOfLeaving) : null);
  // employees.exit (administrators by default).
  if (exiting || rehiring || leavingChange) {
    if ((await permissionScope(session, "employees.exit")) === "NONE") return jsonError("Only an administrator can exit or rehire an employee or change their leaving date", 403);
  }
  let exitDay: Date | undefined;
  if (exiting) {
    if (existing.userId === session.sub || existing.id === session.employeeId) return jsonError("You cannot exit your own record; ask another administrator", 403);
    exitDay = await lastWorkingDay(session.companyId, existing.dateOfJoining, d.dateOfLeaving);
  } else if (leavingChange && d.dateOfLeaving) {
    if (existing.status === "EXITED") await lastWorkingDay(session.companyId, existing.dateOfJoining, d.dateOfLeaving);
    else if (d.dateOfLeaving < isoDay(existing.dateOfJoining)) return jsonError("Date of leaving cannot be before the date of joining");
  } else if (leavingChange && existing.status === "EXITED") {
    return jsonError("An exited employee needs a last working day; rehire them instead");
  }

  for (const [field, label] of [["probationEndsOn", "Probation end"], ["confirmedOn", "Confirmation date"]] as const) {
    const value = d[field];
    if (value && value < isoDay(existing.dateOfJoining)) return jsonError(`${label} cannot be before the date of joining`);
  }
  const warnings: string[] = [];
  if (d.dateOfBirth) {
    const check = dateOfBirthCheck(d.dateOfBirth, isoDay(existing.dateOfJoining), isoDay(await companyDay(session.companyId)));
    if (check.error) return jsonError(check.error);
    if (check.warning) warnings.push(check.warning);
  }

  // A plant-limited user keeps the employee at one of their plants.
  if (d.locationId !== undefined) {
    const plants = await plantIdsFor(session);
    if (plants && !d.locationId) return jsonError("Choose the plant");
    if (plants && d.locationId && !plants.includes(d.locationId)) return jsonError("You do not have access to this plant", 403);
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
  const managerChange = !!d.managerId && d.managerId !== existing.managerId;
  const panChange = !!d.panNumber && d.panNumber !== (existing.panNumber ?? "").toUpperCase();
  const accountChange = !!d.bankAccount && d.bankAccount !== (existing.bankAccount ?? "");
  if (panChange || accountChange) {
    await assertUniqueIdentity(db, session.companyId, id, { panNumber: panChange ? d.panNumber : null, bankAccount: accountChange ? d.bankAccount : null });
  }

  const employee = await db.$transaction(async (tx) => {
    if (managerChange) {
      // One reporting-line change per company at a time, so two concurrent
      // edits cannot each pass the loop check and close a loop together.
      await lockKey(tx, `reporting:${session.companyId}`);
      await assertValidManager(tx, session.companyId, id, d.managerId!);
    }
    // A separation in progress owns the exit: relieve or withdraw it there.
    if (exiting) await assertNoOpenSeparation(tx, id);
    if (rehiring || leavingChange) {
      await tx.$queryRaw`SELECT id FROM Employee WHERE id = ${id} FOR UPDATE`;
      if (await openSettlements(tx, id)) {
        throw new ApiError(409, rehiring
          ? "This employee has a full and final settlement under review or awaiting payment; close or reject it before rehiring"
          : "This employee has a full and final settlement under review or awaiting payment; its last day cannot change now");
      }
    }
    if (d.baseSalary !== undefined) {
      await tx.$queryRaw`SELECT id FROM Employee WHERE id = ${id} FOR UPDATE`;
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
      dateOfLeaving: exiting ? exitDay : rehiring ? null
        : d.dateOfLeaving === undefined ? undefined : d.dateOfLeaving === null ? null : parseDateOnly(d.dateOfLeaving),
      probationEndsOn: d.probationEndsOn === undefined ? undefined : d.probationEndsOn === null ? null : parseDateOnly(d.probationEndsOn),
      confirmedOn: d.confirmedOn === undefined ? undefined : d.confirmedOn === null ? null : parseDateOnly(d.confirmedOn),
    },
  });

  // Keep the login in sync with employment status: exiting deactivates and
  // revokes sessions; only a return from EXITED restores the login. Moving
  // between other statuses never re-enables a login an admin switched off.
  // The same exit effects as DELETE and a separation's relieve step.
  if (exiting) {
    await assertExitAllowed(tx, session.companyId, existing, session);
  } else if (rehiring && existing.userId) {
    await tx.user.update({ where: { id: existing.userId }, data: { isActive: true } });
  }

    const changes = auditChanges(existing, employee, Object.keys(d));
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_UPDATED", entity: "Employee", entityId: id,
      meta: { fields: Object.keys(changes), changes } }, tx);
    if (exiting) {
      await applyExitEffects(tx, { companyId: session.companyId, actorUserId: session.sub, employee: existing, lastDay: exitDay!, reason: "Exited by an administrator" });
      // Same cleanup as a relieved separation: future leave, swaps, pending
      // requests, rotations/roster and delegations after the last day.
      await applyExitCleanup(tx, { companyId: session.companyId, employeeId: id, lastDay: exitDay!, actorUserId: session.sub });
    } else if (statusChange) {
      await recordStatusChange(tx, { companyId: session.companyId, employeeId: id, fromStatus: existing.status, toStatus: employee.status,
        effectiveOn: await companyDay(session.companyId, tx), reason: rehiring ? "Rehired" : `Status changed to ${employee.status}`, changedById: session.sub });
    }
    if (rehiring) await writeAudit({ companyId: session.companyId, userId: session.sub, action: "EMPLOYEE_REHIRED", entity: "Employee", entityId: id,
      meta: { previousLeavingDate: existing.dateOfLeaving ? isoDay(existing.dateOfLeaving) : null, status: employee.status } }, tx);
    return employee;
  });
  return Response.json({ employee, warnings });
});

const exitSchema = z.object({ lastWorkingDay: dateOnlySchema.optional() });

export const DELETE = handle<Ctx>(async (req, ctx) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  // employees.delete (administrators by default), within its scope and plants.
  const scope = await requirePermission(session, "employees.delete", "PLANT");
  const { id } = await ctx.params;
  // The body is optional: without one the last working day is today.
  const body = await req.json().catch(() => null);
  const parsed = exitSchema.safeParse(body ?? {});
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the last working day"));

  const employee = await db.employee.findFirst({
    where: { id, companyId: session.companyId, AND: [await scopedEmployeeWhere(session, scope)] },
    include: { user: true },
  });
  if (!employee) return jsonError("Employee not found", 404);
  if (session.role !== "ADMIN" && employee.user?.role === "ADMIN") return jsonError("Only an administrator can exit an administrator", 403);
  if (employee.status === "EXITED") return jsonError("This employee has already exited");
  // Self-exit and the last-administrator guard (checked again, locked, below).
  await assertExitAllowed(db, session.companyId, employee, session);
  const lastDay = await lastWorkingDay(session.companyId, employee.dateOfJoining, parsed.data.lastWorkingDay);

  /**
   * Soft exit — never hard-delete: attendance, leave, payroll and OT history
   * must survive for statutory compliance. Deactivate the login as well.
   */
  const updated = await db.$transaction(async (tx) => {
    await assertNoOpenSeparation(tx, id);
    const exited = await exitEmployee(tx, { companyId: session.companyId, actor: session, employeeId: id, lastDay, reason: "Exited by an administrator" });
    await applyExitCleanup(tx, { companyId: session.companyId, employeeId: id, lastDay, actorUserId: session.sub });
    return exited;
  });
  return Response.json({ employee: updated });
});
