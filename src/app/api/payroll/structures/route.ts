import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { componentsSchema, lockStructures, readComponents } from "@/lib/salary";

/**
 * Salary structure master (compensation.manage). Listing is open to any
 * scope of the permission; creating and editing a company-wide structure
 * needs the COMPANY scope. A structure that employees (or open increments)
 * use is never deleted, only deactivated; inactive structures stay on the
 * employees already assigned to them but cannot be chosen again.
 */

const name = z.string().trim().min(2, "Name must be at least 2 characters").max(80);
const description = z.string().trim().max(500).nullable().optional();
const currency = z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/, "Currency must be a 3-letter code");

const createSchema = z.object({ name, description, currency: currency.default("INR"), components: componentsSchema, isDefault: z.boolean().default(false) });
const patchSchema = z.object({
  id: z.string().min(1).max(64), name: name.optional(), description, currency: currency.optional(), components: componentsSchema.optional(),
  isDefault: z.literal(true).optional(), isActive: z.boolean().optional(),
});

type StructureRow = Prisma.SalaryStructureGetPayload<{ include: { _count: { select: { employees: true } } } }>;
const view = (row: StructureRow) => ({
  id: row.id, name: row.name, description: row.description, currency: row.currency, isDefault: row.isDefault, isActive: row.isActive,
  updatedAt: row.updatedAt, components: readComponents(row.componentsJson), employeeCount: row._count.employees,
});

export const GET = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  const scope = await requirePermission(session, "compensation.manage");
  const url = new URL(req.url);
  const activeOnly = url.searchParams.get("active") === "1";
  const rows = await db.salaryStructure.findMany({
    where: { companyId: session.companyId, ...(activeOnly ? { isActive: true } : {}) },
    include: { _count: { select: { employees: true } } },
    orderBy: [{ isActive: "desc" }, { isDefault: "desc" }, { name: "asc" }],
  });
  return Response.json({ structures: rows.map(view), viewer: { canEdit: scope === "COMPANY" } });
});

export const POST = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  await requirePermission(session, "compensation.manage", "COMPANY");
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the structure details"));
  const d = parsed.data;
  const structure = await db.$transaction(async (tx) => {
    await lockStructures(tx, session.companyId);
    if (await tx.salaryStructure.findFirst({ where: { companyId: session.companyId, name: { equals: d.name, mode: "insensitive" } }, select: { id: true } })) {
      throw new ApiError(409, "A structure with that name already exists");
    }
    // The first structure of a company becomes its default.
    const first = (await tx.salaryStructure.count({ where: { companyId: session.companyId } })) === 0;
    const isDefault = d.isDefault || first;
    if (isDefault) await tx.salaryStructure.updateMany({ where: { companyId: session.companyId, isDefault: true }, data: { isDefault: false } });
    const created = await tx.salaryStructure.create({
      data: { companyId: session.companyId, name: d.name, description: d.description ?? null, currency: d.currency, componentsJson: d.components as unknown as Prisma.InputJsonArray, isDefault },
      include: { _count: { select: { employees: true } } },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SALARY_STRUCTURE_CREATED", entity: "SalaryStructure", entityId: created.id,
      meta: { name: created.name, isDefault, components: d.components } }, tx);
    return created;
  });
  return Response.json({ structure: view(structure) }, { status: 201 });
});

export const PATCH = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  await requirePermission(session, "compensation.manage", "COMPANY");
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the structure details"));
  const { id, ...d } = parsed.data;
  if (!Object.values(d).some((value) => value !== undefined)) return jsonError("Nothing to change");
  const structure = await db.$transaction(async (tx) => {
    await lockStructures(tx, session.companyId);
    const existing = await tx.salaryStructure.findFirst({ where: { id, companyId: session.companyId } });
    if (!existing) throw new ApiError(404, "Salary structure not found");
    if (d.name && d.name.toLowerCase() !== existing.name.toLowerCase()
      && await tx.salaryStructure.findFirst({ where: { companyId: session.companyId, id: { not: id }, name: { equals: d.name, mode: "insensitive" } }, select: { id: true } })) {
      throw new ApiError(409, "A structure with that name already exists");
    }
    const active = d.isActive ?? existing.isActive;
    if (d.isDefault && !active) throw new ApiError(409, "An inactive structure cannot be the default");
    if (d.isActive === false && existing.isDefault) throw new ApiError(409, "This is the default structure: make another structure the default before deactivating it");
    if (d.isActive === false) {
      const open = await tx.salaryIncrement.count({ where: { companyId: session.companyId, newStructureId: id, status: { in: ["PENDING", "APPROVED"] } } });
      if (open) throw new ApiError(409, `${open} pending or approved increment(s) move employees to this structure; decide or withdraw them first`);
    }
    if (d.isDefault) await tx.salaryStructure.updateMany({ where: { companyId: session.companyId, isDefault: true, id: { not: id } }, data: { isDefault: false } });
    const updated = await tx.salaryStructure.update({
      where: { id },
      data: {
        ...(d.name !== undefined ? { name: d.name } : {}),
        ...(d.description !== undefined ? { description: d.description } : {}),
        ...(d.currency !== undefined ? { currency: d.currency } : {}),
        ...(d.components !== undefined ? { componentsJson: d.components as unknown as Prisma.InputJsonArray } : {}),
        ...(d.isDefault ? { isDefault: true } : {}),
        ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
      },
      include: { _count: { select: { employees: true } } },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: d.isActive === false ? "SALARY_STRUCTURE_DEACTIVATED" : "SALARY_STRUCTURE_UPDATED", entity: "SalaryStructure", entityId: id,
      meta: { fields: Object.keys(d).filter((key) => d[key as keyof typeof d] !== undefined), employees: updated._count.employees,
        ...(d.components ? { before: readComponents(existing.componentsJson), after: d.components } : {}) } }, tx);
    return updated;
  });
  return Response.json({ structure: view(structure) });
});

/** Delete a structure nobody uses. Used ones are deactivated instead (PATCH isActive: false). */
export const DELETE = handle(async (req) => {
  const session = await requireAuth(["ADMIN", "HR", "MANAGER", "EMPLOYEE"]);
  await requirePermission(session, "compensation.manage", "COMPANY");
  const id = new URL(req.url).searchParams.get("id") ?? "";
  if (!id) return jsonError("id is required");
  await db.$transaction(async (tx) => {
    await lockStructures(tx, session.companyId);
    const existing = await tx.salaryStructure.findFirst({ where: { id, companyId: session.companyId }, include: { _count: { select: { employees: true } } } });
    if (!existing) throw new ApiError(404, "Salary structure not found");
    // EmployeeSalary cascades from its structure: deleting a used one would erase salaries.
    if (existing._count.employees) throw new ApiError(409, `${existing._count.employees} employee(s) are on this structure; deactivate it instead of deleting`);
    const referenced = await tx.salaryIncrement.count({ where: { companyId: session.companyId, OR: [{ newStructureId: id }, { oldStructureId: id }] } });
    if (referenced) throw new ApiError(409, "Salary revisions refer to this structure; deactivate it instead of deleting");
    if (existing.isDefault) throw new ApiError(409, "This is the default structure: make another structure the default first");
    await tx.salaryStructure.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "SALARY_STRUCTURE_DELETED", entity: "SalaryStructure", entityId: id, meta: { name: existing.name } }, tx);
  });
  return Response.json({ ok: true });
});
