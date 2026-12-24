import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { computeGratuity } from "./gratuity";
import { compensation } from "./payroll-inputs";
import { isDaLike } from "./payroll/codes";
import { ruleFor } from "./statutory-rules";

const missingWages = () =>
  new ApiError(409, "Verify the last-drawn basic and DA before computing gratuity");

/** Shared by both preview endpoints and settlement creation. Inside a financial
 * transaction callers must pass tx so dates, wages and recoveries agree.
 * DA must be an earning with a dearness-allowance code (DA_LIKE_CODES: DA or
 * VDA) in the salary structure.
 *
 * Formula factors (ceiling, days per year, divisor, minimum service) come from
 * the published GRATUITY rule in force on the last working day, the plant
 * state's rule winning over the central one; without one, the documented
 * defaults in gratuity.ts apply (unchanged behaviour).
 *
 * The wage basis is exactly the one payroll pays from: the latest basic
 * revision effective on or before the last working day, else the assigned
 * salary's basic, else Employee.baseSalary (employees created through the UI
 * have no EmployeeSalary row, so payroll paid them baseSalary with no DA).
 * Missing, zero or not-yet-effective wages still fail closed.
 */
export async function gratuityPreview(
  companyId: string,
  code: string,
  tx: Prisma.TransactionClient = db,
) {
  const employee = await tx.employee.findFirst({
    where: { companyId, employeeCode: code, status: "EXITED" },
    select: {
      id: true,
      employeeCode: true,
      firstName: true,
      lastName: true,
      dateOfJoining: true,
      dateOfLeaving: true,
      baseSalary: true,
      location: { select: { state: true } },
    },
  });
  if (!employee?.dateOfLeaving)
    throw new ApiError(
      404,
      "Select an exited employee with a recorded last working day",
    );
  const salary = await tx.employeeSalary.findUnique({
    where: { employeeId: employee.id },
    include: { structure: true },
  });
  // A salary that only starts after the last working day was never drawn.
  if (salary && salary.effectiveFrom > employee.dateOfLeaving) throw missingWages();
  const revision = await tx.salaryRevision.findFirst({
    where: { employeeId: employee.id, effectiveFrom: { lte: employee.dateOfLeaving } },
    orderBy: { effectiveFrom: "desc" },
    select: { basicAmount: true },
  });
  const basicMonthly = Number(
    revision?.basicAmount ?? salary?.basicAmount ?? employee.baseSalary ?? 0,
  );
  if (!Number.isFinite(basicMonthly) || !(basicMonthly > 0)) throw missingWages();
  const { components } = compensation(
    basicMonthly,
    salary ? salary.structure.componentsJson : [],
  );
  const dearnessAllowanceMonthly = components
    .filter(
      (item) => item.type === "EARNING" && isDaLike(item.code.trim()),
    )
    .reduce(
      (sum, item) =>
        sum +
        (item.calcType === "FIXED"
          ? item.value
          : (basicMonthly * item.value) / 100),
      0,
    );
  const rule = await ruleFor(tx, {
    companyId, kind: "GRATUITY", state: employee.location?.state?.trim() || null, on: employee.dateOfLeaving,
  });
  const result = computeGratuity({
    dateOfJoining: employee.dateOfJoining,
    dateOfLeaving: employee.dateOfLeaving,
    basicMonthly,
    dearnessAllowanceMonthly,
    allow240DayEligibility: process.env.GRATUITY_ALLOW_240_DAYS === "true",
    ...(rule
      ? {
          ceiling: rule.payload.ceilingAmount,
          daysPerYear: rule.payload.daysPerYear,
          divisor: rule.payload.divisor,
          minimumServiceYears: rule.payload.minimumServiceYears,
          source: `published gratuity rule v${rule.version} (${rule.sourceRef})`,
        }
      : {}),
  });
  return {
    employee: {
      code: employee.employeeCode,
      name: `${employee.firstName} ${employee.lastName}`,
      dateOfJoining: employee.dateOfJoining,
      dateOfLeaving: employee.dateOfLeaving,
    },
    basicMonthly,
    dearnessAllowanceMonthly,
    wageSource: revision
      ? ("SALARY_REVISION" as const)
      : salary
        ? ("EMPLOYEE_SALARY" as const)
        : ("EMPLOYEE_BASE_SALARY" as const),
    ruleSource: rule ? `rule:${rule.id} v${rule.version}` : "default (no published gratuity rule)",
    ...result,
  };
}

export function assertGratuityAmount(amount: number, entitlement: number) {
  if (Math.round(amount * 100) > Math.round(entitlement * 100)) {
    throw new ApiError(
      409,
      `Gratuity exceeds the computed entitlement (INR ${entitlement.toFixed(2)}). Record discretionary payments separately under other amounts.`,
    );
  }
}
