import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { allOf, plantEmployeeFilter, plantIdsFor, scopedEmployeeWhere } from "@/lib/plant-scope";
import { lifecycleMap } from "@/lib/lifecycle";
import { buildTree, subtreeIds } from "./_lib";

const MAX_CHAIN = 100;

/**
 * Reporting tree of current (non-exited) staff, from managerId, plus the
 * department tree with heads. Visibility follows `employees.view`:
 * COMPANY/PLANT (ADMIN, HR) everyone at the viewer's plants; TEAM (MANAGER)
 * the viewer's whole subtree; OWN (EMPLOYEE) the viewer and their chain of
 * managers. Plant access always narrows. ?locationId= narrows to one plant;
 * someone whose manager is hidden becomes a root.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "employees.view");
  const locationId = new URL(req.url).searchParams.get("locationId") || "";
  const companyId = session.companyId;
  const current: Prisma.EmployeeWhereInput = { companyId, status: { not: "EXITED" } };
  const plant = await plantEmployeeFilter(session);

  let where: Prisma.EmployeeWhereInput;
  if (scope === "COMPANY" || scope === "PLANT") {
    where = allOf(current, await scopedEmployeeWhere(session, scope));
  } else if (scope === "TEAM" || scope === "OWN") {
    if (!session.employeeId) return jsonError("Your login is not linked to an employee record", 403);
    let ids: string[];
    if (scope === "TEAM") {
      const links = await db.employee.findMany({ where: current, select: { id: true, managerId: true } });
      ids = [...subtreeIds(session.employeeId, links)];
    } else {
      ids = [session.employeeId];
      let cursor = (await db.employee.findFirst({ where: { id: session.employeeId, companyId }, select: { managerId: true } }))?.managerId ?? null;
      for (let hops = 0; cursor && !ids.includes(cursor) && hops < MAX_CHAIN; hops++) {
        ids.push(cursor);
        cursor = (await db.employee.findFirst({ where: { id: cursor, companyId }, select: { managerId: true } }))?.managerId ?? null;
      }
    }
    where = allOf(current, { id: { in: ids } }, plant);
  } else {
    return jsonError("You do not have permission for this action", 403);
  }
  if (locationId) where = allOf(where, { locationId });

  const employees = await db.employee.findMany({
    where,
    select: {
      id: true, employeeCode: true, firstName: true, lastName: true, managerId: true, status: true,
      designation: { select: { id: true, title: true, level: true } },
      department: { select: { id: true, name: true } },
      location: { select: { id: true, name: true } },
    },
    take: 20000,
  });
  const lifecycles = await lifecycleMap(db, employees);
  const people = buildTree(
    employees.map((e) => ({
      id: e.id, parentId: e.managerId, employeeCode: e.employeeCode, name: `${e.firstName} ${e.lastName}`.trim(),
      designation: e.designation?.title ?? null, designationLevel: e.designation?.level ?? null,
      department: e.department, plant: e.location, lifecycle: lifecycles.get(e.id) ?? "Live",
    })),
    (n) => `${String(999 - (n.designationLevel ?? 0)).padStart(3, "0")}${n.name.toLowerCase()}`,
  );

  // Departments of the viewer's plants (plus company-wide ones) with their heads.
  const plantIds = await plantIdsFor(session);
  const departments = await db.department.findMany({
    where: { companyId, AND: [
      ...(plantIds ? [{ OR: [{ locationId: null }, { locationId: { in: plantIds } }] }] : []),
      ...(locationId ? [{ OR: [{ locationId: null }, { locationId }] }] : []),
    ] },
    select: { id: true, name: true, code: true, parentDepartmentId: true, headEmployeeId: true, location: { select: { id: true, name: true } } },
  });
  const headIds = departments.map((d) => d.headEmployeeId).filter((id): id is string => !!id);
  const heads = headIds.length ? await db.employee.findMany({ where: { companyId, id: { in: headIds } }, select: { id: true, firstName: true, lastName: true, employeeCode: true, status: true, designation: { select: { title: true } } } }) : [];
  const broad = scope === "COMPANY" || scope === "PLANT";
  const counts = new Map<string, number>();
  for (const e of employees) if (e.department) counts.set(e.department.id, (counts.get(e.department.id) ?? 0) + 1);
  const departmentTree = buildTree(
    departments.map((d) => {
      const head = heads.find((h) => h.id === d.headEmployeeId);
      return {
        id: d.id, parentId: d.parentDepartmentId, name: d.name, code: d.code, plant: d.location,
        head: head ? { id: head.id, name: `${head.firstName} ${head.lastName}`.trim(), employeeCode: head.employeeCode, designation: head.designation?.title ?? null, exited: head.status === "EXITED" } : null,
        // Headcounts only for viewers who see the whole plant.
        headcount: broad ? counts.get(d.id) ?? 0 : null,
      };
    }),
    (d) => d.name.toLowerCase(),
  );

  const locations = broad
    ? await db.location.findMany({ where: { companyId, ...(plantIds ? { id: { in: plantIds } } : {}) }, select: { id: true, name: true }, orderBy: { name: "asc" } })
    : [];
  return Response.json({ scope, total: employees.length, people, departments: departmentTree, locations, viewerEmployeeId: session.employeeId ?? null });
});
