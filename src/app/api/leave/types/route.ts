import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";

/**
 * Leave types (CL / SL / EL / Comp-off ...). Each employee's yearly balance
 * is opened from the type's quota, monthly accrual and carry-forward rules the
 * first time they use it in a year; changing a type affects balances opened
 * after the change, not ones that already exist.
 */

const fields = {
  name: z.string().trim().min(2).max(80),
  code: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/, "Code may only contain letters, numbers and hyphens").transform((v) => v.toUpperCase()),
  annualQuota: z.number().min(0).max(365),
  accrualPerMonth: z.number().min(0).max(31),
  isCarryForward: z.boolean(),
  maxCarryForward: z.number().min(0).max(365),
  isEncashable: z.boolean(),
  requiresDocument: z.boolean(),
  isPaid: z.boolean(),
};

const createSchema = z.object({
  name: fields.name,
  code: fields.code,
  annualQuota: fields.annualQuota.default(12),
  accrualPerMonth: fields.accrualPerMonth.default(0),
  isCarryForward: fields.isCarryForward.default(false),
  maxCarryForward: fields.maxCarryForward.default(0),
  isEncashable: fields.isEncashable.default(false),
  requiresDocument: fields.requiresDocument.default(false),
  isPaid: fields.isPaid.default(true),
});
const patchSchema = z.object({
  name: fields.name.optional(),
  code: fields.code.optional(),
  annualQuota: fields.annualQuota.optional(),
  accrualPerMonth: fields.accrualPerMonth.optional(),
  isCarryForward: fields.isCarryForward.optional(),
  maxCarryForward: fields.maxCarryForward.optional(),
  isEncashable: fields.isEncashable.optional(),
  requiresDocument: fields.requiresDocument.optional(),
  isPaid: fields.isPaid.optional(),
});

/** Prisma Decimals serialise as strings; the settings form edits numbers. */
function toJson<T extends { annualQuota: unknown; accrualPerMonth: unknown; maxCarryForward: unknown }>(t: T) {
  return { ...t, annualQuota: Number(t.annualQuota), accrualPerMonth: Number(t.accrualPerMonth), maxCarryForward: Number(t.maxCarryForward) };
}

export const GET = handle(async () => {
  const session = await requireAuth();
  const leaveTypes = await db.leaveType.findMany({
    where: { companyId: session.companyId },
    include: { _count: { select: { requests: true, balances: true } } },
    orderBy: { code: "asc" },
  });
  return Response.json({
    leaveTypes: leaveTypes.map(({ _count, ...t }) => ({ ...toJson(t), requestCount: _count.requests, balanceCount: _count.balances })),
  });
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid leave type"));
  const d = parsed.data;
  const clash = await db.leaveType.findUnique({ where: { companyId_code: { companyId: session.companyId, code: d.code } } });
  if (clash) return jsonError(`Leave type code ${d.code} already exists`, 409);
  const leaveType = await db.$transaction(async (tx) => {
    const leaveType = await tx.leaveType.create({
      data: { companyId: session.companyId, ...d, maxCarryForward: d.isCarryForward ? d.maxCarryForward : 0 },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LEAVE_TYPE_CREATED", entity: "LeaveType", entityId: leaveType.id, meta: { code: d.code, annualQuota: d.annualQuota } }, tx);
    return leaveType;
  });
  return Response.json({ leaveType: toJson(leaveType) }, { status: 201 });
});

async function findOwn(companyId: string, id: string | null) {
  if (!id) return null;
  const leaveType = await db.leaveType.findUnique({ where: { id }, include: { _count: { select: { requests: true, balances: true } } } });
  return leaveType && leaveType.companyId === companyId ? leaveType : null;
}

export const PATCH = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Leave type not found", 404);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid leave type"));
  const d = parsed.data;
  if (d.code && d.code !== existing.code) {
    const clash = await db.leaveType.findUnique({ where: { companyId_code: { companyId: session.companyId, code: d.code } } });
    if (clash) return jsonError(`Leave type code ${d.code} already exists`, 409);
  }
  const carry = d.isCarryForward ?? existing.isCarryForward;
  const leaveType = await db.$transaction(async (tx) => {
    const leaveType = await tx.leaveType.update({
      where: { id: existing.id },
      data: { ...d, ...(carry ? {} : { maxCarryForward: 0 }) },
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LEAVE_TYPE_UPDATED", entity: "LeaveType", entityId: leaveType.id, meta: { fields: Object.keys(d) } }, tx);
    return leaveType;
  });
  return Response.json({ leaveType: toJson(leaveType) });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN", "HR"]);
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Leave type not found", 404);
  // Deleting cascades to balances and requests, so only unused types may go.
  if (existing._count.requests > 0 || existing._count.balances > 0) {
    return jsonError(`${existing.code} is already used by ${existing._count.requests} request(s) and ${existing._count.balances} balance(s); it cannot be deleted`, 409);
  }
  await db.$transaction(async (tx) => {
    await tx.leaveType.delete({ where: { id: existing.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LEAVE_TYPE_DELETED", entity: "LeaveType", entityId: existing.id, meta: { code: existing.code } }, tx);
  });
  return Response.json({ ok: true });
});
