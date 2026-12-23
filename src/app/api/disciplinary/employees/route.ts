import { db } from "@/lib/db";
import { handle, requireAuth } from "@/lib/api";
import { requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";

/** Employees the viewer may raise a case against (disciplinary.raise scope, not themself, not exited). ?q= searches name/code. */
export const GET = handle(async (req) => {
  const session = await requireAuth();
  const scope = await requirePermission(session, "disciplinary.raise", "OWN");
  const q = new URL(req.url).searchParams.get("q")?.trim() || "";
  const employees = await db.employee.findMany({
    where: {
      AND: [
        { companyId: session.companyId, status: { not: "EXITED" } },
        session.employeeId ? { id: { not: session.employeeId } } : {},
        await scopedEmployeeWhere(session, scope),
        q ? { OR: [{ firstName: { contains: q, mode: "insensitive" } }, { lastName: { contains: q, mode: "insensitive" } }, { employeeCode: { contains: q, mode: "insensitive" } }] } : {},
      ],
    },
    select: { id: true, employeeCode: true, firstName: true, lastName: true, designation: { select: { title: true } }, location: { select: { name: true } } },
    orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    take: 50,
  });
  return Response.json({
    employees: employees.map((e) => ({ id: e.id, employeeCode: e.employeeCode, name: `${e.firstName} ${e.lastName}`.trim(), designation: e.designation?.title ?? null, plant: e.location?.name ?? null })),
  });
});
