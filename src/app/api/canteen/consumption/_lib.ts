/** Shared by the canteen consumption routes (not a route file). */

const iso = (d: Date) => d.toISOString().slice(0, 10);

/** Why a meal cannot be recorded for this employee on `date` (YYYY-MM-DD), or null. */
export function employmentProblem(employee: { dateOfJoining: Date; dateOfLeaving: Date | null }, date: string, today: string): string | null {
  if (date > today) return "A meal cannot be recorded for a future date";
  if (date < iso(employee.dateOfJoining)) return "The date is before the employee joined";
  if (employee.dateOfLeaving && date > iso(employee.dateOfLeaving)) return "The date is after the employee left";
  return null;
}
