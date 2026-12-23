import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { complianceGaps } from "@/lib/training";
import { filterOptions, optionalAccess, trainingClock } from "../_lib";

/**
 * Mandatory programme compliance for the employees the viewer may see
 * (training.view): per programme how many are required and compliant, and
 * every employee missing a current, unexpired certificate.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const view = await optionalAccess(session, "training.view") ?? await optionalAccess(session, "training.manage");
  if (!view) await requirePermission(session, "training.view", "OWN");
  const url = new URL(req.url);
  const programId = url.searchParams.get("programId") || "";
  const locationId = url.searchParams.get("locationId") || "";
  const departmentId = url.searchParams.get("departmentId") || "";
  const mine = url.searchParams.get("view") === "mine";
  const employeeWhere: Prisma.EmployeeWhereInput = {
    AND: [
      { companyId: session.companyId, status: { not: "EXITED" } },
      mine ? { id: session.employeeId ?? "" } : view!.employees,
      ...(locationId ? [{ locationId }] : []),
      ...(departmentId ? [{ departmentId }] : []),
    ],
  };
  const [programs, employees] = await Promise.all([
    db.trainingProgram.findMany({ where: { companyId: session.companyId, isMandatory: true, isActive: true, ...(programId ? { id: programId } : {}) }, select: { id: true, title: true, locationId: true, validityMonths: true }, orderBy: { title: "asc" } }),
    db.employee.findMany({ where: employeeWhere, select: { id: true, employeeCode: true, firstName: true, lastName: true, locationId: true, departmentId: true }, orderBy: { employeeCode: "asc" }, take: 10000 }),
  ]);
  const ids = employees.map((e) => e.id);
  const programIds = programs.map((p) => p.id);
  const [certs, assignments] = ids.length && programIds.length ? await Promise.all([
    db.trainingCertificate.findMany({ where: { companyId: session.companyId, supersededAt: null, programId: { in: programIds }, employeeId: { in: ids } }, select: { employeeId: true, programId: true, expiresOn: true, certifiedOn: true } }),
    db.trainingAssignment.findMany({ where: { programId: { in: programIds }, employeeId: { in: ids } }, select: { employeeId: true, programId: true, status: true, dueDate: true, sessionId: true } }),
  ]) : [[], []];
  const { today } = await trainingClock(session.companyId);
  const result = complianceGaps(programs, employees, certs, assignments, today);
  const options = await filterOptions(session, await plantIdsFor(session));
  return Response.json({ ...result, ...options, on: today.toISOString().slice(0, 10) });
});
