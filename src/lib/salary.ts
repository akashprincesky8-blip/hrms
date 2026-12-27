import { z } from "zod";
import type { Prisma, SalaryStructure } from "@prisma/client";
import { ApiError } from "./errors";
import { lockKey } from "./db-lock";
import { writeAudit } from "./audit";
import { companyDay } from "./lifecycle";
import { assertPayrollOpen } from "./statutory-rules";
import type { SalaryComponent } from "./rules";

/**
 * Salary structures, structure assignment and basic-salary revisions.
 *
 * What payroll reads (src/app/api/payroll/run/route.ts):
 *   basic      = latest SalaryRevision on or before the month end,
 *                else EmployeeSalary.basicAmount, else Employee.baseSalary
 *   components = the employee's CURRENT EmployeeSalary.structure
 *   and it refuses a month that starts before EmployeeSalary.effectiveFrom
 *   (it cannot reconstruct an older structure).
 *
 * So a basic change is always written as a SalaryRevision at its effective
 * date (with a baseline revision for the old basic, like the employee PATCH
 * does), and EmployeeSalary / Employee.baseSalary are kept equal to the basic
 * in force today. A structure change moves EmployeeSalary.effectiveFrom to the
 * change date, so months before it can no longer be re-run with the wrong
 * structure.
 */

type Tx = Prisma.TransactionClient;
type LockTx = Parameters<typeof lockKey>[0];

/** Codes the payroll engine adds itself; a structure may not reuse them (see compensation()). */
export const RESERVED_COMPONENT_CODES = ["GATE", "ADVANCE", "LWF", "OT_PAY", "LOP", "LATE", "PF", "ESI", "PT", "TDS", "CANTEEN", "LEAVE_ENC"] as const;
/** Benefit deductions are added by payroll as BEN_<code>. */
export const RESERVED_COMPONENT_PREFIX = "BEN_";

const componentSchema = z.object({
  code: z.string().trim().min(1, "Component code is required").max(20, "Component code must be 20 characters or fewer")
    .transform((code) => code.toUpperCase())
    .refine((code) => /^[A-Z][A-Z0-9_]*$/.test(code), "Component code may use letters, digits and _ only, starting with a letter"),
  name: z.string().trim().min(1, "Component name is required").max(80),
  type: z.enum(["EARNING", "DEDUCTION"]),
  calcType: z.enum(["FIXED", "PERCENT_OF_BASIC"]),
  value: z.number().finite().nonnegative("Component value cannot be negative").max(10_000_000),
});

/** Structure components: unique codes, no BASIC (it comes from the employee), no payroll codes, percent 0–100. */
export const componentsSchema = z.array(componentSchema).max(40, "A structure can have at most 40 components").superRefine((items, ctx) => {
  const seen = new Set<string>();
  items.forEach((item, index) => {
    if (item.code === "BASIC") ctx.addIssue({ code: "custom", path: [index, "code"], message: "Basic comes from each employee's salary; do not add a BASIC component" });
    if ((RESERVED_COMPONENT_CODES as readonly string[]).includes(item.code) || item.code.startsWith(RESERVED_COMPONENT_PREFIX)) ctx.addIssue({ code: "custom", path: [index, "code"], message: `${item.code} is calculated by payroll; use another code` });
    if (seen.has(item.code)) ctx.addIssue({ code: "custom", path: [index, "code"], message: `Component code ${item.code} is used twice` });
    seen.add(item.code);
    if (item.calcType === "PERCENT_OF_BASIC" && item.value > 100) ctx.addIssue({ code: "custom", path: [index, "value"], message: `${item.name}: a percent of basic must be between 0 and 100` });
  });
});

export type StructureComponent = z.infer<typeof componentSchema> & SalaryComponent;

/** Components stored on a structure, or [] when the JSON is not a valid list. */
export function readComponents(json: Prisma.JsonValue): SalaryComponent[] {
  const parsed = z.array(componentSchema).safeParse(json);
  return parsed.success ? parsed.data : [];
}

export const round2 = (value: number) => Math.round(value * 100) / 100;
const num = (value: Prisma.Decimal | number | string | null | undefined) => (value == null ? null : Number(value.toString()));
export const isoDay = (date: Date) => date.toISOString().slice(0, 10);
export const isMonthStart = (date: Date) => date.getUTCDate() === 1;

/** Lock the employee row for a pay change and load what the helpers need. */
export async function lockEmployeeForPay(tx: Tx, companyId: string, employeeId: string) {
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM Employee WHERE id = ${employeeId} AND companyId = ${companyId} FOR UPDATE`;
  if (!rows.length) throw new ApiError(404, "Employee not found");
  return tx.employee.findUniqueOrThrow({
    where: { id: employeeId },
    select: {
      id: true, companyId: true, employeeCode: true, firstName: true, lastName: true, status: true, dateOfJoining: true, dateOfLeaving: true,
      baseSalary: true, designationId: true, locationId: true, departmentId: true, userId: true,
      salary: { select: { id: true, structureId: true, basicAmount: true, effectiveFrom: true } },
    },
  });
}
export type PayEmployee = Awaited<ReturnType<typeof lockEmployeeForPay>>;

/** Basic in force on `date`, read exactly as payroll reads it. */
export async function basicAsOf(tx: Pick<Tx, "salaryRevision">, employee: Pick<PayEmployee, "id" | "baseSalary" | "salary">, date: Date): Promise<number> {
  const revision = await tx.salaryRevision.findFirst({ where: { employeeId: employee.id, effectiveFrom: { lte: date } }, orderBy: { effectiveFrom: "desc" }, select: { basicAmount: true } });
  return num(revision?.basicAmount ?? employee.salary?.basicAmount ?? employee.baseSalary) ?? 0;
}

/**
 * Write the basic from `effectiveFrom`. When no revision exists before that
 * date, the basic that applied until then is first recorded at its own start
 * (EmployeeSalary.effectiveFrom or the joining date) so earlier months keep
 * reading the old amount.
 */
export async function writeBasicRevision(tx: Tx, input: { employee: PayEmployee; effectiveFrom: Date; basic: number; actorUserId: string }) {
  const { employee, effectiveFrom } = input;
  const earlier = await tx.salaryRevision.count({ where: { employeeId: employee.id, effectiveFrom: { lt: effectiveFrom } } });
  const baseline = employee.salary?.effectiveFrom ?? employee.dateOfJoining;
  const oldBasic = num(employee.salary?.basicAmount ?? employee.baseSalary) ?? 0;
  if (!earlier && baseline < effectiveFrom && oldBasic > 0) {
    await tx.salaryRevision.upsert({
      where: { employeeId_effectiveFrom: { employeeId: employee.id, effectiveFrom: baseline } }, update: {},
      create: { employeeId: employee.id, effectiveFrom: baseline, basicAmount: oldBasic, changedBy: input.actorUserId },
    });
  }
  await tx.salaryRevision.upsert({
    where: { employeeId_effectiveFrom: { employeeId: employee.id, effectiveFrom } },
    create: { employeeId: employee.id, effectiveFrom, basicAmount: round2(input.basic), changedBy: input.actorUserId },
    update: { basicAmount: round2(input.basic), changedBy: input.actorUserId },
  });
}

/**
 * Bring EmployeeSalary and Employee.baseSalary in line with today's basic and,
 * when `structureId` changes, move the employee onto that structure from
 * `structureFrom`.
 */
export async function syncCurrentSalary(tx: Tx, input: { employee: PayEmployee; today: Date; structureId?: string | null; structureFrom?: Date; designationId?: string | null }) {
  const { employee } = input;
  const current = await basicAsOf(tx, employee, input.today);
  const changeStructure = !!input.structureId && input.structureId !== employee.salary?.structureId;
  if (changeStructure) {
    await tx.employeeSalary.upsert({
      where: { employeeId: employee.id },
      create: { employeeId: employee.id, structureId: input.structureId!, basicAmount: current, effectiveFrom: input.structureFrom ?? input.today },
      update: { structureId: input.structureId!, basicAmount: current, effectiveFrom: input.structureFrom ?? input.today },
    });
  } else if (employee.salary) {
    await tx.employeeSalary.update({ where: { employeeId: employee.id }, data: { basicAmount: current } });
  }
  await tx.employee.update({
    where: { id: employee.id },
    data: { baseSalary: current, ...(input.designationId ? { designationId: input.designationId } : {}) },
  });
  return current;
}

/** An active structure of the company, or a 400/404 explaining why not. */
export async function usableStructure(tx: Pick<Tx, "salaryStructure">, companyId: string, structureId: string): Promise<SalaryStructure> {
  const structure = await tx.salaryStructure.findFirst({ where: { id: structureId, companyId } });
  if (!structure) throw new ApiError(404, "Salary structure not found");
  if (!structure.isActive) throw new ApiError(409, `${structure.name} is inactive; choose an active structure`);
  return structure;
}

/** Serialise structure master writes per company (one default at a time). */
export function lockStructures(tx: LockTx, companyId: string) {
  return lockKey(tx, `salary-structures:${companyId}`);
}

/** SalaryIncrement.sourceRef of a structure assignment waiting for the previous month's payroll. */
export const STRUCTURE_ASSIGNMENT_REF = "structure-assignment";

const monthKey = (date: Date) => `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}`;

/**
 * Payroll reads the CURRENT structure and refuses a month that starts before
 * EmployeeSalary.effectiveFrom (it cannot rebuild an older structure). So a
 * structure change from `effectiveFrom` must wait while the month before it
 * can still be calculated on the old structure: the employee was employed
 * before that date, the month before has no calculated or approved run, and
 * either the company has earlier payroll history or the employee's
 * attendance is recorded in that month (it is going to be paid).
 * Returns the month that must be calculated first, or null (move now).
 */
export async function structureChangeWaitsFor(tx: Pick<Tx, "payrollRun" | "attendanceRecord">, input: { companyId: string; employeeId: string; effectiveFrom: Date; dateOfJoining: Date }): Promise<string | null> {
  const from = input.effectiveFrom;
  if (from <= input.dateOfJoining) return null;
  const prevStart = new Date(Date.UTC(from.getUTCFullYear(), from.getUTCMonth() - 1, 1));
  const prevMonth = monthKey(prevStart);
  if (await tx.payrollRun.count({ where: { companyId: input.companyId, month: prevMonth, status: { in: ["COMPLETED", "LOCKED"] } } })) return null;
  if (await tx.payrollRun.count({ where: { companyId: input.companyId, month: { lt: prevMonth } } })) return prevMonth;
  const since = input.dateOfJoining > prevStart ? input.dateOfJoining : prevStart;
  const worked = await tx.attendanceRecord.count({ where: { companyId: input.companyId, employeeId: input.employeeId, date: { gte: since, lt: from } } });
  return worked ? prevMonth : null;
}

/**
 * Put an employee on a structure (first time or a change) from `effectiveFrom`,
 * optionally with a new basic. The date must be the joining date or the first
 * of a month, on or after joining, not after today (unless the employee joins
 * later and it is the joining date), and outside every processed payroll.
 *
 * When the month before `effectiveFrom` still has to be calculated on the old
 * structure (structureChangeWaitsFor), the basic revision is written now but
 * the structure change is scheduled like an approved increment (kind
 * RESTRUCTURE, sourceRef STRUCTURE_ASSIGNMENT_REF): applyDueIncrements moves
 * it once that month is calculated, or the payroll run of the effective
 * month does. `scheduled` then describes it and `salary` is the unchanged
 * current salary (null when the employee had none).
 */
export async function assignStructure(tx: Tx, input: {
  companyId: string; employeeId: string; structureId: string; effectiveFrom: Date; basic?: number | null; actorUserId: string; reason?: string | null;
}) {
  const employee = await lockEmployeeForPay(tx, input.companyId, input.employeeId);
  if (employee.status === "EXITED") throw new ApiError(409, "This employee has left; their salary can no longer change");
  const structure = await usableStructure(tx, input.companyId, input.structureId);
  const today = await companyDay(input.companyId, tx);
  const { effectiveFrom } = input;
  const joined = employee.dateOfJoining;
  if (effectiveFrom < joined) throw new ApiError(400, `The effective date cannot be before the joining date (${isoDay(joined)})`);
  if (!isMonthStart(effectiveFrom) && effectiveFrom.getTime() !== joined.getTime()) {
    throw new ApiError(400, "Payroll applies a structure for whole months: use the first day of a month (or the joining date)");
  }
  const latest = joined > today ? joined : today;
  if (effectiveFrom > latest) throw new ApiError(400, "A structure can only be assigned from today or earlier; for a future change propose an increment instead");
  await assertPayrollOpen(tx, input.companyId, effectiveFrom, null, "Changing this employee's salary structure");

  const oldBasic = await basicAsOf(tx, employee, effectiveFrom);
  const basic = input.basic != null ? round2(input.basic) : oldBasic;
  if (!(basic > 0)) throw new ApiError(400, "Enter the employee's monthly basic salary");
  const basicChanged = basic !== oldBasic;
  const before = employee.salary?.structureId ?? null;
  if (before === structure.id && !basicChanged) throw new ApiError(409, `This employee is already on ${structure.name} with that basic`);
  const waitsFor = before !== structure.id
    ? await structureChangeWaitsFor(tx, { companyId: input.companyId, employeeId: employee.id, effectiveFrom, dateOfJoining: joined })
    : null;
  if (waitsFor) {
    const pending = await tx.salaryIncrement.findFirst({ where: { employeeId: employee.id, status: { in: ["PENDING", "APPROVED"] }, OR: [{ effectiveFrom }, { sourceRef: STRUCTURE_ASSIGNMENT_REF }] }, select: { effectiveFrom: true, sourceRef: true } });
    if (pending) {
      throw new ApiError(409, pending.sourceRef === STRUCTURE_ASSIGNMENT_REF
        ? `A structure change from ${isoDay(pending.effectiveFrom)} is already scheduled for this employee; withdraw it under Payroll → Increments before assigning another`
        : "This employee already has an increment pending or approved from that date; decide it first");
    }
  }
  if (basicChanged) await writeBasicRevision(tx, { employee, effectiveFrom, basic, actorUserId: input.actorUserId });
  // A first assignment or a structure change: payroll reads the structure from this date on.
  // A future joiner's basic is the one from their joining date.
  const asOf = effectiveFrom > today ? effectiveFrom : today;
  if (waitsFor) {
    // Basic in step today; the structure follows once `waitsFor` is calculated.
    await syncCurrentSalary(tx, { employee, today: asOf });
    const scheduled = await tx.salaryIncrement.create({
      data: {
        companyId: input.companyId, employeeId: employee.id, kind: "RESTRUCTURE", effectiveFrom, oldBasic, newBasic: basic,
        percent: oldBasic > 0 && basicChanged ? round2(((basic - oldBasic) / oldBasic) * 100) : null,
        oldStructureId: before, newStructureId: structure.id,
        reason: input.reason?.trim() || `Structure assignment: ${structure.name}`,
        sourceRef: STRUCTURE_ASSIGNMENT_REF, status: "APPROVED", requestedById: input.actorUserId,
      },
    }).catch((error: unknown) => {
      if ((error as { code?: string }).code === "P2002") throw new ApiError(409, "This employee already has an increment pending or approved from that date; decide it first");
      throw error;
    });
    await writeAudit({
      companyId: input.companyId, userId: input.actorUserId, action: "SALARY_STRUCTURE_SCHEDULED", entity: "SalaryIncrement", entityId: scheduled.id,
      meta: { employeeId: employee.id, fromStructureId: before, toStructureId: structure.id, effectiveFrom: isoDay(effectiveFrom), waitsFor,
        basicBefore: oldBasic, basicAfter: basic, reason: input.reason ?? null },
    }, tx);
    const salary = await tx.employeeSalary.findUnique({ where: { employeeId: employee.id } });
    return { salary, scheduled: { id: scheduled.id, effectiveFrom, waitsFor, structureName: structure.name } };
  }
  await syncCurrentSalary(tx, before === structure.id ? { employee, today: asOf } : { employee, today: asOf, structureId: structure.id, structureFrom: effectiveFrom });
  const salary = await tx.employeeSalary.findUniqueOrThrow({ where: { employeeId: employee.id } });
  await writeAudit({
    companyId: input.companyId, userId: input.actorUserId, action: "SALARY_STRUCTURE_ASSIGNED", entity: "EmployeeSalary", entityId: salary.id,
    meta: { employeeId: employee.id, fromStructureId: before, toStructureId: structure.id, effectiveFrom: isoDay(effectiveFrom),
      basicBefore: oldBasic, basicAfter: basic, reason: input.reason ?? null },
  }, tx);
  return { salary, scheduled: null };
}

/**
 * Give a newly created employee a salary structure: `structureId` when given,
 * else the company's active default; with neither, nothing is assigned and
 * payroll keeps using Employee.baseSalary as before. Call inside the
 * transaction that creates the employee.
 */
export async function assignStructureOnHire(tx: Tx, input: {
  companyId: string; employeeId: string; structureId?: string | null; basic: number; effectiveFrom: Date; actorUserId: string;
}) {
  const structure = input.structureId
    ? await usableStructure(tx, input.companyId, input.structureId)
    : await tx.salaryStructure.findFirst({ where: { companyId: input.companyId, isDefault: true, isActive: true } });
  if (!structure) return null;
  const basic = round2(Math.max(0, input.basic));
  const salary = await tx.employeeSalary.create({
    data: { employeeId: input.employeeId, structureId: structure.id, basicAmount: basic, effectiveFrom: input.effectiveFrom },
  });
  if (basic > 0) {
    await tx.salaryRevision.upsert({
      where: { employeeId_effectiveFrom: { employeeId: input.employeeId, effectiveFrom: input.effectiveFrom } },
      create: { employeeId: input.employeeId, effectiveFrom: input.effectiveFrom, basicAmount: basic, changedBy: input.actorUserId },
      update: {},
    });
  }
  await writeAudit({
    companyId: input.companyId, userId: input.actorUserId, action: "SALARY_STRUCTURE_ASSIGNED", entity: "EmployeeSalary", entityId: salary.id,
    meta: { employeeId: input.employeeId, fromStructureId: null, toStructureId: structure.id, effectiveFrom: isoDay(input.effectiveFrom), onHire: true, defaulted: !input.structureId },
  }, tx);
  return salary;
}
