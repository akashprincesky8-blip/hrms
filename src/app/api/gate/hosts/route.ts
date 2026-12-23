import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { permissionScope } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { deskAccess } from "@/lib/gate";
import { personName } from "@/lib/notify";

/**
 * Employees the viewer may name as a visitor's host: those within their
 * gate.visitors.invite scope, plus (for the security desk) anyone at the
 * desk's plants. Name, code, department and plant only.
 */
export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const q = (new URL(req.url).searchParams.get("q") ?? "").trim().slice(0, 60);
  const [scope, desk] = await Promise.all([permissionScope(session, "gate.visitors.invite"), deskAccess(session)]);
  const reach: Prisma.EmployeeWhereInput[] = [];
  if (scope !== "NONE") reach.push(await scopedEmployeeWhere(session, scope));
  if (desk) reach.push(desk.plants ? { locationId: { in: desk.plants } } : {});
  if (!reach.length) return Response.json({ hosts: [] });
  const search: Prisma.EmployeeWhereInput = q
    ? { OR: [{ firstName: { contains: q, mode: "insensitive" } }, { lastName: { contains: q, mode: "insensitive" } }, { employeeCode: { contains: q, mode: "insensitive" } }] }
    : {};
  const rows = await db.employee.findMany({
    where: { AND: [{ companyId: session.companyId, status: { not: "EXITED" } }, { OR: reach }, search] },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, department: { select: { name: true } }, location: { select: { name: true } } },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    take: 25,
  });
  return Response.json({
    hosts: rows.map((row) => ({ id: row.id, code: row.employeeCode, name: personName(row), department: row.department?.name ?? null, plant: row.location?.name ?? null })),
  });
});
