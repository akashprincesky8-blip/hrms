import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { dateOnlySchema } from "@/lib/validation";
import { parseDateOnly } from "@/lib/utils";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { scopedEmployeeWhere } from "@/lib/plant-scope";
import { assignStructure } from "@/lib/salary";
import { applyDueIncrements } from "@/lib/handlers/increment";

/**
 * Who is on which structure (GET) and putting an employee on a structure
 * (POST). Both need compensation.manage and only reach employees within that
 * scope (plants). Basic amounts are shown only with employees.pay.view.
 */

export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "compensation.manage");
  const payScope = await permissionScope(session, "employees.pay.view");
  const url = new URL(req.url);
  const q = url.searchParams.get("q")?.trim().slice(0, 80) || "";
  const structureId = url.searchParams.get("structureId") || "";
  const unassigned = url.searchParams.get("unassigned") === "1";
  const where: Prisma.EmployeeWhereInput = {
    companyId: session.companyId,
    status: { not: "EXITED" },
    AND: [
      await scopedEmployeeWhere(session, scope),
      ...(q ? [{ OR: [{ firstName: { contains: q, mode: "insensitive" as const } }, { lastName: { contains: q, mode: "insensitive" as const } }, { employeeCode: { contains: q, mode: "insensitive" as const } }] }] : []),
      ...(structureId ? [{ salary: { is: { structureId } } }] : []),
      ...(unassigned ? [{ salary: { is: null } }] : []),
    ],
  };
  const [rows, total] = await Promise.all([
    db.employee.findMany({
      where,
      select: {
        id: true, employeeCode: true, firstName: true, lastName: true, dateOfJoining: true, baseSalary: true,
        designation: { select: { title: true } }, location: { select: { name: true } },
        salary: { select: { structureId: true, basicAmount: true, effectiveFrom: true, structure: { select: { name: true } } } },
      },
      orderBy: { employeeCode: "asc" },
      take: 200,
    }),
    db.employee.count({ where }),
  ]);
  const showPay = payScope !== "NONE";
  const employees = rows.map((row) => ({
    id: row.id, employeeCode: row.employeeCode, name: `${row.firstName} ${row.lastName}`.trim(), dateOfJoining: row.dateOfJoining,
    designation: row.designation?.title ?? null, location: row.location?.name ?? null,
    structureId: row.salary?.structureId ?? null, structureName: row.salary?.structure.name ?? null, effectiveFrom: row.salary?.effectiveFrom ?? null,
    basic: showPay ? Number((row.salary?.basicAmount ?? row.baseSalary).toString()) : null,
  }));
  return Response.json({ employees, total, viewer: { showPay } });
});

const assignSchema = z.object({
  employeeId: z.string().min(1).max(64),
  structureId: z.string().min(1).max(64),
  effectiveFrom: dateOnlySchema,
  basic: z.number().finite().positive("Basic must be more than zero").max(100_000_000).nullable().optional(),
  reason: z.string().trim().max(500).nullable().optional(),
});

export const POST = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "compensation.manage");
  const parsed = assignSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the assignment details"));
  const d = parsed.data;
  const visible = await db.employee.findFirst({ where: { AND: [{ id: d.employeeId, companyId: session.companyId }, await scopedEmployeeWhere(session, scope)] }, select: { id: true } });
  if (!visible) return jsonError("Employee not found", 404);
  const salary = await db.$transaction(async (tx) => {
    // Finish increments that took effect first, so this change starts from today's salary.
    await applyDueIncrements(tx, session.companyId);
    return assignStructure(tx, {
      companyId: session.companyId, employeeId: visible.id, structureId: d.structureId, effectiveFrom: parseDateOnly(d.effectiveFrom)!,
      basic: d.basic ?? null, actorUserId: session.sub, reason: d.reason ?? null,
    });
  });
  return Response.json({ salary: { id: salary.id, structureId: salary.structureId, effectiveFrom: salary.effectiveFrom } });
});
