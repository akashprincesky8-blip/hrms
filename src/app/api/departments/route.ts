import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";

export const GET = handle(async () => {
  const session = await requireAuth();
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
}).refine((value) => value.kind !== "DEPARTMENT" || !!value.code, {
  message: "Department code is required",
  path: ["code"],
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the name and code"));

  const d = parsed.data;
  if (d.kind === "DEPARTMENT") {
    const dept = await db.$transaction(async (tx) => {
    const dept = await tx.department.create({
      data: { companyId: session.companyId, name: d.name, code: d.code!.toUpperCase() },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "DEPARTMENT_CREATED", entity: "Department", entityId: dept.id }, tx);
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
});

/** Rename a department (name/code) or designation (title/level). */
export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = updateSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the name and code"));
  const d = parsed.data;
  const where = { id: d.id, companyId: session.companyId };
  await db.$transaction(async (tx) => {
    if (d.kind === "DEPARTMENT") {
      if (!(await tx.department.count({ where }))) throw new ApiError(404, "Department not found");
      await tx.department.update({ where: { id: d.id }, data: { name: d.name, ...(d.code ? { code: d.code.toUpperCase() } : {}) } });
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
  const session = await requireAuth(["ADMIN", "HR"]);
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
