import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import type { Prisma } from "@prisma/client";

type Tx = Pick<Prisma.TransactionClient, "department" | "employee" | "location">;
const MAX_DEPARTMENT_DEPTH = 100;

/**
 * Parent and head of a department: both must belong to this company, the
 * head must be a current employee, and a parent must not sit below the
 * department itself (departmentId = null for a new department).
 */
async function checkStructure(tx: Tx, companyId: string, departmentId: string | null, input: { parentDepartmentId?: string | null; headEmployeeId?: string | null; locationId?: string | null }) {
  // Plant the department belongs to (null = company-wide): same company only.
  if (input.locationId && !(await tx.location.count({ where: { id: input.locationId, companyId } }))) {
    throw new ApiError(400, "The plant does not belong to this company");
  }
  if (input.headEmployeeId) {
    const head = await tx.employee.findFirst({ where: { id: input.headEmployeeId, companyId }, select: { status: true } });
    if (!head) throw new ApiError(400, "The department head must be an employee of this company");
    if (head.status === "EXITED") throw new ApiError(400, "The department head has exited; choose a current employee");
  }
  if (!input.parentDepartmentId) return;
  if (input.parentDepartmentId === departmentId) throw new ApiError(400, "A department cannot be its own parent");
  const parent = await tx.department.findFirst({ where: { id: input.parentDepartmentId, companyId }, select: { parentDepartmentId: true } });
  if (!parent) throw new ApiError(400, "The parent department does not belong to this company");
  if (!departmentId) return;
  const seen = new Set([input.parentDepartmentId]);
  let cursor = parent.parentDepartmentId;
  for (let hops = 0; cursor; hops++) {
    if (cursor === departmentId) throw new ApiError(400, "That parent is already below this department; it would create a loop");
    if (seen.has(cursor) || hops >= MAX_DEPARTMENT_DEPTH) throw new ApiError(400, "The department tree above that parent is not valid");
    seen.add(cursor);
    const next = await tx.department.findFirst({ where: { id: cursor, companyId }, select: { parentDepartmentId: true } });
    cursor = next?.parentDepartmentId ?? null;
  }
}

/** org.manage (ADMIN/HR by default). */
async function orgSession() {
  const session = await requireAuth();
  await requirePermission(session, "org.manage", "COMPANY");
  return session;
}

export const GET = handle(async () => {
  // Staff only: labour-provider logins have their own portal.
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const departments = await db.department.findMany({
    where: { companyId: session.companyId },
    include: { _count: { select: { employees: true } } },
    orderBy: { name: "asc" },
    take: 500,
  });
  const designations = await db.designation.findMany({
    where: { companyId: session.companyId },
    orderBy: { level: "asc" },
    take: 500,
  });
  return Response.json({ departments, designations });
});

const createSchema = z.object({
  name: z.string().trim().min(1),
  code: z.string().trim().min(1).optional(),
  kind: z.enum(["DEPARTMENT", "DESIGNATION"]).default("DEPARTMENT"),
  level: z.number().int().min(1).optional(),
  parentDepartmentId: z.string().min(1).nullable().optional(),
  headEmployeeId: z.string().min(1).nullable().optional(),
  locationId: z.string().min(1).nullable().optional(),
}).refine((value) => value.kind !== "DEPARTMENT" || !!value.code, {
  message: "Department code is required",
  path: ["code"],
});

export const POST = handle(async (req: Request) => {
  const session = await orgSession();
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the name and code"));

  const d = parsed.data;
  if (d.kind === "DEPARTMENT") {
    const dept = await db.$transaction(async (tx) => {
    await checkStructure(tx, session.companyId, null, d);
    const dept = await tx.department.create({
      data: { companyId: session.companyId, name: d.name, code: d.code!.toUpperCase(),
        parentDepartmentId: d.parentDepartmentId ?? null, headEmployeeId: d.headEmployeeId ?? null, locationId: d.locationId ?? null },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "DEPARTMENT_CREATED", entity: "Department", entityId: dept.id,
      meta: { name: dept.name, code: dept.code, parentDepartmentId: dept.parentDepartmentId, headEmployeeId: dept.headEmployeeId, locationId: dept.locationId } }, tx);
    return dept;
  });
    return Response.json({ department: dept }, { status: 201 });
  }
  const desig = await db.$transaction(async (tx) => {
    const desig = await tx.designation.create({
    data: { companyId: session.companyId, title: d.name, level: d.level ?? 1 },
  });
  await writeAudit({ companyId: session.companyId, userId: session.sub, action: "DESIGNATION_CREATED", entity: "Designation", entityId: desig.id }, tx);
    return desig;
  });
  return Response.json({ designation: desig }, { status: 201 });
});

const updateSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["DEPARTMENT", "DESIGNATION"]),
  name: z.string().trim().min(1),
  code: z.string().trim().min(1).optional(),
  level: z.number().int().min(1).optional(),
  parentDepartmentId: z.string().min(1).nullable().optional(),
  headEmployeeId: z.string().min(1).nullable().optional(),
  locationId: z.string().min(1).nullable().optional(),
});

/** Rename a department (name/code, parent, head) or designation (title/level). */
export const PATCH = handle(async (req: Request) => {
  const session = await orgSession();
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the name and code"));
  const d = parsed.data;
  const where = { id: d.id, companyId: session.companyId };
  await db.$transaction(async (tx) => {
    if (d.kind === "DEPARTMENT") {
      if (!(await tx.department.count({ where }))) throw new ApiError(404, "Department not found");
      if (d.parentDepartmentId) {
        // Serialise tree edits in a company so two moves cannot form a loop together.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`departments:${session.companyId}`}))`;
      }
      await checkStructure(tx, session.companyId, d.id, d);
      await tx.department.update({ where: { id: d.id }, data: {
        name: d.name, ...(d.code ? { code: d.code.toUpperCase() } : {}),
        ...(d.parentDepartmentId !== undefined ? { parentDepartmentId: d.parentDepartmentId } : {}),
        ...(d.headEmployeeId !== undefined ? { headEmployeeId: d.headEmployeeId } : {}),
        ...(d.locationId !== undefined ? { locationId: d.locationId } : {}),
      } });
    } else {
      if (!(await tx.designation.count({ where }))) throw new ApiError(404, "Designation not found");
      await tx.designation.update({ where: { id: d.id }, data: { title: d.name, ...(d.level ? { level: d.level } : {}) } });
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: `${d.kind}_UPDATED`, entity: d.kind === "DEPARTMENT" ? "Department" : "Designation", entityId: d.id }, tx);
  });
  return Response.json({ ok: true });
});

/** Delete an unused department or designation; one still assigned to people is refused. */
export const DELETE = handle(async (req: Request) => {
  const session = await orgSession();
  const params = new URL(req.url).searchParams;
  const id = params.get("id");
  const kind = params.get("kind") === "DESIGNATION" ? "DESIGNATION" : "DEPARTMENT";
  if (!id) return jsonError("Missing id");
  await db.$transaction(async (tx) => {
    const where = { id, companyId: session.companyId };
    const found = kind === "DEPARTMENT" ? await tx.department.count({ where }) : await tx.designation.count({ where });
    if (!found) throw new ApiError(404, kind === "DEPARTMENT" ? "Department not found" : "Designation not found");
    const assigned = await tx.employee.count({ where: kind === "DEPARTMENT" ? { departmentId: id } : { designationId: id } });
    if (assigned) throw new ApiError(409, `${assigned} employee(s) still use it — move them first`);
    if (kind === "DEPARTMENT") {
      await tx.department.updateMany({ where: { parentDepartmentId: id }, data: { parentDepartmentId: null } });
      await tx.department.delete({ where: { id } });
    } else {
      await tx.designation.delete({ where: { id } });
    }
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: `${kind}_DELETED`, entity: kind === "DEPARTMENT" ? "Department" : "Designation", entityId: id }, tx);
  });
  return Response.json({ ok: true });
});
