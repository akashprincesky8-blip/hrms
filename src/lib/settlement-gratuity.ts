import type { Prisma } from "@prisma/client";
import { db } from "./db";
import { ApiError } from "./errors";
import { computeGratuity } from "./gratuity";
import { compensation } from "./payroll-inputs";

/** Shared by both preview endpoints and settlement creation. Inside a financial
 * transaction callers must pass tx so dates, wages and recoveries agree.
 * DA must be an earning with the explicit code DA in the salary structure.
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
  if (!salary || salary.effectiveFrom > employee.dateOfLeaving) {
    throw new ApiError(
      409,
      "Verify the last-drawn basic and DA before computing gratuity",
    );
  }
  const basicMonthly = Number(salary.basicAmount);
  const { components } = compensation(
    basicMonthly,
    salary.structure.componentsJson,
  );
  const dearnessAllowanceMonthly = components
    .filter(
      (item) => item.type === "EARNING" && item.code.toUpperCase() === "DA",
    )
    .reduce(
      (sum, item) =>
        sum +
        (item.calcType === "FIXED"
          ? item.value
          : (basicMonthly * item.value) / 100),
      0,
    );
  const result = computeGratuity({
    dateOfJoining: employee.dateOfJoining,
    dateOfLeaving: employee.dateOfLeaving,
    basicMonthly,
    dearnessAllowanceMonthly,
    allow240DayEligibility: process.env.GRATUITY_ALLOW_240_DAYS === "true",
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
