import type { Prisma } from "@prisma/client";
import { loadSuspensions, SUSPENSION_STATUSES } from "@/lib/discipline-pay";

type Db = Pick<Prisma.TransactionClient, "disciplinaryCase">;

export interface SuspendedEmployee { employeeId: string; employeeCode: string; name: string; days: string[] }

/**
 * Disciplinary suspension days for the attendance register, within the
 * viewer's existing scope:
 *   - `employeeId` set (an employee's own register, or HR filtering one
 *     employee): that employee's days only;
 *   - `employeeId` null and `companyWide` (ADMIN/HR register): every employee
 *     of the company suspended during the month;
 *   - otherwise nothing.
 * Payroll treats these days under the discipline policy (normally loss of pay
 * plus a subsistence allowance); this only marks them.
 */
export async function attendanceSuspensions(db: Db, input: { companyId: string; employeeId: string | null; companyWide: boolean; from: Date; to: Date }) {
  const { companyId, employeeId, from, to } = input;
  let employees: { employeeId: string; employeeCode: string; name: string }[] = [];
  if (employeeId) {
    employees = [{ employeeId, employeeCode: "", name: "" }];
  } else if (input.companyWide) {
    const cases = await db.disciplinaryCase.findMany({
      where: {
        companyId, action: "SUSPENSION", status: { in: [...SUSPENSION_STATUSES] },
        actionFrom: { not: null, lte: to }, actionTo: { not: null, gte: from },
      },
      select: { employeeId: true, employee: { select: { employeeCode: true, firstName: true, lastName: true } } },
      distinct: ["employeeId"],
    });
    employees = cases.map((c) => ({ employeeId: c.employeeId, employeeCode: c.employee.employeeCode, name: `${c.employee.firstName} ${c.employee.lastName}`.trim() }));
  }
  const byEmployee = await loadSuspensions(db, companyId, employees.map((e) => e.employeeId), from, to);
  const keys = new Set<string>();
  for (const [id, days] of byEmployee) for (const day of days) keys.add(`${id}:${day.date}`);
  return {
    /** Suspended dates (YYYY-MM-DD) of the single employee in scope; empty for the company-wide view. */
    suspendedDays: employeeId ? (byEmployee.get(employeeId) ?? []).map((d) => d.date) : [],
    /** Company-wide view only: who was suspended during the period, and when. */
    suspendedEmployees: employeeId ? [] : employees
      .map((e) => ({ ...e, days: (byEmployee.get(e.employeeId) ?? []).map((d) => d.date) }))
      .filter((e) => e.days.length > 0)
      .sort((a, b) => a.employeeCode.localeCompare(b.employeeCode)) satisfies SuspendedEmployee[],
    isSuspended: (recordEmployeeId: string, date: Date | string) => keys.has(`${recordEmployeeId}:${typeof date === "string" ? date.slice(0, 10) : date.toISOString().slice(0, 10)}`),
  };
}
