import type { Employee, EmploymentType, Gender, Prisma } from "@prisma/client";
import { ApiError } from "./errors";
import { writeAudit } from "./audit";
import { recordStatusChange } from "./lifecycle";
import { assignStructureOnHire } from "./salary";
import { assertUniqueIdentity, assertValidManager, sensitiveFieldsSet } from "@/app/api/employees/_lib";

/**
 * The one place an Employee row is created: POST /api/employees and the
 * recruitment offer conversion both call `createEmployeeTx`, so the checks
 * and side effects cannot drift apart.
 *
 *   - employee code (upper-case) and email (case-insensitive) unique in the company;
 *   - department, designation, plant, manager and shift belong to the company;
 *     the manager is a current employee and the plant is one the actor may use;
 *   - PAN and bank account not on another current employee;
 *   - optional login (the caller hashes the temporary password outside the
 *     transaction); a login email taken anywhere gets a generic message, so
 *     the answer does not reveal accounts of other companies;
 *   - status history "Joined", salary structure on hire, EMPLOYEE_CREATED audit
 *     (pay, bank and statutory numbers are named, never stored).
 */

type Tx = Prisma.TransactionClient;

export interface EmployeeActor {
  companyId: string;
  /** User id of the person creating the record. */
  sub: string;
  /** Plants the actor may place people at; null = any plant of the company. */
  plants: string[] | null;
}

export interface EmployeeCreateInput {
  employeeCode: string;
  firstName: string;
  lastName: string;
  email: string;
  phone?: string | null;
  gender?: Gender | null;
  dateOfBirth?: Date | null;
  dateOfJoining: Date;
  departmentId?: string | null;
  designationId?: string | null;
  locationId?: string | null;
  managerId?: string | null;
  defaultShiftId?: string | null;
  employmentType?: EmploymentType;
  baseSalary?: number;
  bankName?: string | null;
  bankAccount?: string | null;
  bankIfsc?: string | null;
  panNumber?: string | null;
  uanNumber?: string | null;
  pfNumber?: string | null;
  esiNumber?: string | null;
  /** Statutory applicability (defaults: PF and EPS apply, no higher pension, PT applies). */
  pfApplicable?: boolean;
  epsEligible?: boolean;
  higherPensionOpted?: boolean;
  ptExempt?: boolean;
  noticePeriodDays?: number | null;
  skillCategory?: string | null;
  /** Chosen structure, else the company default; none = payroll keeps using baseSalary. */
  salaryStructureId?: string | null;
  probationEndsOn?: Date | null;
  confirmedOn?: Date | null;
  /** bcrypt hash of the temporary password; null = no login. */
  passwordHash: string | null;
  /** Extra audit fields, e.g. { fromOfferId }. */
  auditMeta?: Record<string, unknown>;
}

/** Message for a login email that cannot be used; deliberately the same whoever holds it. */
export const LOGIN_EMAIL_UNAVAILABLE = "This email cannot be used for a login";
const LOGIN_EMAIL_HINT = `${LOGIN_EMAIL_UNAVAILABLE}. Use another email, or add the employee without a login`;
export const EMPLOYEE_CLASH = "An employee with this email or code already exists";

const blank = (value: string | null | undefined) => (value == null ? null : value.trim() === "" ? null : value.trim());
const iso = (date: Date) => date.toISOString().slice(0, 10);

function prismaCode(error: unknown) {
  return typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : undefined;
}

export async function createEmployeeTx(tx: Tx, actor: EmployeeActor, input: EmployeeCreateInput): Promise<Employee> {
  const { companyId } = actor;
  const email = input.email.trim().toLowerCase();
  const employeeCode = input.employeeCode.trim().toUpperCase();
  if (!employeeCode) throw new ApiError(400, "Enter the employee code");
  if ((input.probationEndsOn && input.probationEndsOn < input.dateOfJoining) || (input.confirmedOn && input.confirmedOn < input.dateOfJoining)) {
    throw new ApiError(400, "Probation end and confirmation date cannot be before the date of joining");
  }

  const clash = await tx.employee.findFirst({
    where: { companyId, OR: [{ email: { equals: email, mode: "insensitive" } }, { employeeCode: { equals: employeeCode, mode: "insensitive" } }] },
    select: { id: true },
  });
  if (clash) throw new ApiError(409, EMPLOYEE_CLASH);

  const departmentId = blank(input.departmentId);
  const designationId = blank(input.designationId);
  const locationId = blank(input.locationId);
  const managerId = blank(input.managerId);
  const defaultShiftId = blank(input.defaultShiftId);
  const counts = await Promise.all([
    departmentId ? tx.department.count({ where: { id: departmentId, companyId } }) : 1,
    designationId ? tx.designation.count({ where: { id: designationId, companyId } }) : 1,
    locationId ? tx.location.count({ where: { id: locationId, companyId } }) : 1,
    managerId ? tx.employee.count({ where: { id: managerId, companyId } }) : 1,
    defaultShiftId ? tx.shiftType.count({ where: { id: defaultShiftId, companyId } }) : 1,
  ]);
  if (counts.some((count) => count !== 1)) throw new ApiError(404, "One or more selected organization values were not found");
  // A plant-limited user places people only at their plants; without a plant
  // the new record would drop out of their own view at once.
  if (actor.plants) {
    if (!locationId) throw new ApiError(400, "Choose the plant");
    if (!actor.plants.includes(locationId)) throw new ApiError(403, "You do not have access to this plant");
  }
  if (managerId) await assertValidManager(tx, companyId, null, managerId);
  await assertUniqueIdentity(tx, companyId, null, { panNumber: blank(input.panNumber), bankAccount: blank(input.bankAccount) });

  let userId: string | null = null;
  if (input.passwordHash) {
    if (await tx.user.findUnique({ where: { email }, select: { id: true } })) throw new ApiError(409, LOGIN_EMAIL_HINT);
    const user = await tx.user.create({ data: { email, passwordHash: input.passwordHash, role: "EMPLOYEE", companyId, mustChangePassword: true } })
      .catch((error: unknown) => { throw prismaCode(error) === "P2002" ? new ApiError(409, LOGIN_EMAIL_HINT) : error; });
    userId = user.id;
  }

  const baseSalary = input.baseSalary ?? 0;
  const employee = await tx.employee.create({
    data: {
      companyId, employeeCode, email, firstName: input.firstName.trim(), lastName: input.lastName.trim(),
      phone: blank(input.phone), gender: input.gender ?? null, dateOfBirth: input.dateOfBirth ?? null, dateOfJoining: input.dateOfJoining,
      departmentId, designationId, locationId, managerId, defaultShiftId,
      employmentType: input.employmentType ?? "PERMANENT", baseSalary,
      bankName: blank(input.bankName), bankAccount: blank(input.bankAccount), bankIfsc: blank(input.bankIfsc),
      panNumber: blank(input.panNumber), uanNumber: blank(input.uanNumber), pfNumber: blank(input.pfNumber), esiNumber: blank(input.esiNumber),
      pfApplicable: input.pfApplicable ?? true, epsEligible: input.epsEligible ?? true,
      higherPensionOpted: input.higherPensionOpted ?? false, ptExempt: input.ptExempt ?? false,
      userId, noticePeriodDays: input.noticePeriodDays ?? null, skillCategory: input.skillCategory ?? null,
      probationEndsOn: input.probationEndsOn ?? null, confirmedOn: input.confirmedOn ?? null,
    },
  }).catch((error: unknown) => { throw prismaCode(error) === "P2002" ? new ApiError(409, EMPLOYEE_CLASH) : error; });

  await recordStatusChange(tx, { companyId, employeeId: employee.id, fromStatus: null, toStatus: employee.status,
    effectiveOn: employee.dateOfJoining, reason: "Joined", changedById: actor.sub, lifecycle: "Live" });
  await assignStructureOnHire(tx, { companyId, employeeId: employee.id, structureId: input.salaryStructureId ?? null,
    basic: baseSalary, effectiveFrom: employee.dateOfJoining, actorUserId: actor.sub });
  await writeAudit({ companyId, userId: actor.sub, action: "EMPLOYEE_CREATED", entity: "Employee", entityId: employee.id, meta: {
    employeeCode, name: `${employee.firstName} ${employee.lastName}`, email, dateOfJoining: iso(employee.dateOfJoining), employmentType: employee.employmentType,
    departmentId, designationId, locationId, managerId, defaultShiftId, skillCategory: employee.skillCategory, login: !!userId,
    statutory: { pfApplicable: employee.pfApplicable, epsEligible: employee.epsEligible, higherPensionOpted: employee.higherPensionOpted, ptExempt: employee.ptExempt },
    sensitiveFieldsSet: sensitiveFieldsSet({ ...input, baseSalary }),
    ...(input.auditMeta ?? {}),
  } }, tx);
  return employee;
}
