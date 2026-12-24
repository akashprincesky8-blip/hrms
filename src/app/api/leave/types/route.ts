import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requirePermission } from "@/lib/permissions";
import { ACCRUAL_MODES } from "@/lib/leave";

/**
 * Leave types (CL / SL / EL / Comp-off ...). Each employee's yearly balance
 * is opened from the type's quota, monthly accrual and carry-forward rules the
 * first time they use it in a year; changing a type affects balances opened
 * after the change, not ones that already exist.
 *
 * accrualMode: ANNUAL (default) credits the quota at the start of the year
 * (prorated by accrualPerMonth for mid-year joiners); MONTHLY credits
 * accrualPerMonth for every completed month, up to the quota.
 * sandwichRule (default off): week-offs and holidays between two leave days
 * of one request are charged as leave.
 * Day values are kept to two decimals (Decimal(6,2) columns).
 */

/** Leave day figures: two decimals, within Decimal(6,2). */
const dayValue = (max: number) => z.number().min(0).max(max).multipleOf(0.01);

const fields = {
  name: z.string().trim().min(2).max(80),
  code: z.string().trim().min(1).max(10).regex(/^[A-Za-z0-9-]+$/, "Code may only contain letters, numbers and hyphens").transform((v) => v.toUpperCase()),
  annualQuota: dayValue(365),
  accrualPerMonth: dayValue(31),
  isCarryForward: z.boolean(),
  maxCarryForward: dayValue(365),
  isEncashable: z.boolean(),
  requiresDocument: z.boolean(),
  isPaid: z.boolean(),
  sandwichRule: z.boolean(),
  accrualMode: z.enum(ACCRUAL_MODES as [string, ...string[]]),
};

const MONTHLY_NEEDS_RATE = "Monthly accrual needs the days credited per month";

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
  sandwichRule: fields.sandwichRule.default(false),
  accrualMode: fields.accrualMode.default("ANNUAL"),
}).refine((d) => d.accrualMode !== "MONTHLY" || d.accrualPerMonth > 0, { message: MONTHLY_NEEDS_RATE, path: ["accrualPerMonth"] });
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
  sandwichRule: fields.sandwichRule.optional(),
  accrualMode: fields.accrualMode.optional(),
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

async function requireManager() {
  const session = await requireAuth();
  await requirePermission(session, "leave.types.manage", "COMPANY");
  return session;
}

export const POST = handle(async (req: Request) => {
  const session = await requireManager();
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
  const session = await requireManager();
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Leave type not found", 404);
  const parsed = patchSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid leave type"));
  const d = parsed.data;
  if ((d.accrualMode ?? existing.accrualMode) === "MONTHLY" && !((d.accrualPerMonth ?? Number(existing.accrualPerMonth)) > 0)) return jsonError(MONTHLY_NEEDS_RATE);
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
  const session = await requireManager();
  const existing = await findOwn(session.companyId, new URL(req.url).searchParams.get("id"));
  if (!existing) return jsonError("Leave type not found", 404);
  // Only unused types may go. The usage check runs in the deleting
  // transaction, and requests / balances block the delete at the database
  // (NO ACTION), so a request filed meanwhile fails the delete instead of
  // being lost.
  await db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "LeaveType" WHERE id = ${existing.id} FOR UPDATE`;
    const [requests, balances, encashments, credits] = await Promise.all([
      tx.leaveRequest.count({ where: { leaveTypeId: existing.id } }),
      tx.leaveBalance.count({ where: { leaveTypeId: existing.id } }),
      tx.leaveEncashment.count({ where: { leaveTypeId: existing.id } }),
      tx.compOffCredit.count({ where: { leaveTypeId: existing.id } }),
    ]);
    if (requests > 0 || balances > 0 || encashments > 0 || credits > 0) {
      throw new ApiError(409, `${existing.code} is already used by ${requests} request(s) and ${balances} balance(s)${encashments ? `, ${encashments} encashment(s)` : ""}${credits ? `, ${credits} comp-off credit(s)` : ""}; it cannot be deleted`);
    }
    await tx.leaveType.delete({ where: { id: existing.id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LEAVE_TYPE_DELETED", entity: "LeaveType", entityId: existing.id, meta: { code: existing.code } }, tx);
  });
  return Response.json({ ok: true });
});
