import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { plantIdsFor } from "@/lib/plant-scope";
import { skillMatrix } from "@/lib/training";
import { filterOptions, optionalAccess, trainingClock } from "../../_lib";

/**
 * Skill matrix for the employees the viewer may see (training.view): each
 * employee's level per skill, and the gap to each skill's target level per
 * department or plant (`groupBy=department|plant`).
 */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const view = await optionalAccess(session, "training.view") ?? await optionalAccess(session, "training.manage");
  if (!view) await requirePermission(session, "training.view", "OWN");
  const manage = await optionalAccess(session, "training.manage");
  const url = new URL(req.url);
  const groupBy = url.searchParams.get("groupBy") || "department";
  if (groupBy !== "department" && groupBy !== "plant") return jsonError("groupBy must be department or plant");
  const locationId = url.searchParams.get("locationId") || "";
  const departmentId = url.searchParams.get("departmentId") || "";
  const category = url.searchParams.get("category") || "";
  const employeeWhere: Prisma.EmployeeWhereInput = {
    AND: [{ companyId: session.companyId, status: { not: "EXITED" } }, view!.employees, ...(locationId ? [{ locationId }] : []), ...(departmentId ? [{ departmentId }] : [])],
  };
  const [skills, employees] = await Promise.all([
    db.skill.findMany({ where: { companyId: session.companyId, ...(category ? { category } : {}) }, select: { id: true, name: true, category: true, targetLevel: true }, orderBy: [{ category: "asc" }, { name: "asc" }] }),
    db.employee.findMany({ where: employeeWhere, select: { id: true, employeeCode: true, firstName: true, lastName: true, locationId: true, departmentId: true }, orderBy: { employeeCode: "asc" }, take: 5000 }),
  ]);
  const levels = skills.length && employees.length
    ? await db.employeeSkill.findMany({ where: { skillId: { in: skills.map((s) => s.id) }, employeeId: { in: employees.map((e) => e.id) } }, select: { employeeId: true, skillId: true, level: true, expiryAt: true, certifiedAt: true } })
    : [];
  const options = await filterOptions(session, await plantIdsFor(session));
  const names = new Map<string, string>((groupBy === "department" ? options.departments : options.locations).map((g) => [g.id, g.name]));
  if (groupBy === "plant") {
    // Plants outside the viewer's filter list can still appear through their employees.
    const missing = [...new Set(employees.map((e) => e.locationId).filter((v): v is string => !!v && !names.has(v)))];
    for (const l of missing.length ? await db.location.findMany({ where: { id: { in: missing }, companyId: session.companyId }, select: { id: true, name: true } }) : []) names.set(l.id, l.name);
  }
  const { today } = await trainingClock(session.companyId);
  const matrix = skillMatrix(skills, employees, levels, today, groupBy, names);
  return Response.json({ skills, ...matrix, ...options, groupBy, viewer: { canManage: !!manage, employeeId: session.employeeId ?? null } });
});
