import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError } from "@/lib/api";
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
  if (!parsed.success) return jsonError("Invalid data");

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
