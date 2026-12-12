import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth } from "@/lib/api";
import { computeGratuity } from "@/lib/gratuity";

/**
 * Read-only statutory gratuity preview for an exited employee.
 *
 * It deliberately writes nothing: the reviewer keeps authority over the amount,
 * while the settlement route refuses anything above this figure. The basis is
 * returned so it can be pasted into the settlement's `gratuityBasis` field.
 */
export const GET = handle(async (req: Request) => {
  const { companyId } = await requireAuth(["ADMIN", "HR"]);
  const code = new URL(req.url).searchParams.get("code")?.trim();
  if (!code) return jsonError("Employee code missing");
  const employee = await db.employee.findFirst({
    where: { companyId, employeeCode: code, status: "EXITED" },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, dateOfJoining: true, dateOfLeaving: true },
  });
  if (!employee) throw new ApiError(404, "Select an exited employee of this company");
  if (!employee.dateOfLeaving) throw new ApiError(409, "Record the last working day before computing gratuity");
  const salary = await db.employeeSalary.findUnique({ where: { employeeId: employee.id }, select: { basicAmount: true } });
  const basicMonthly = Number(salary?.basicAmount ?? 0);
  const result = computeGratuity({
    dateOfJoining: employee.dateOfJoining,
    dateOfLeaving: employee.dateOfLeaving,
    basicMonthly,
  });
  return Response.json({
    employee: {
      code: employee.employeeCode,
      name: `${employee.firstName} ${employee.lastName}`,
      dateOfJoining: employee.dateOfJoining,
      dateOfLeaving: employee.dateOfLeaving,
    },
    basicMonthly,
    ...result,
  });
});
