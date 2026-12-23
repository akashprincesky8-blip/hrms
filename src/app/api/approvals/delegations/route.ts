import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyUsers } from "@/lib/notify";
import { APPROVAL_MODULE_LIST, approvalModuleLabel, approvalPeople, companyToday, isApprovalModule } from "@/lib/approvals";
import { parseDateOnly } from "@/lib/utils";

const dateOnly = z.string().refine((value) => parseDateOnly(value) != null, "Use a valid date (YYYY-MM-DD)");
const createSchema = z.object({
  /** ADMIN only: delegate someone else's approvals. Default: my own. */
  fromUserId: z.string().min(1).optional(),
  toUserId: z.string().min(1),
  /** Null or omitted = every module. */
  module: z.string().refine(isApprovalModule, "Choose a module from the list").nullish(),
  startsOn: dateOnly,
  endsOn: dateOnly,
  reason: z.string().trim().max(500).optional(),
});

/**
 * Delegations I gave or received (ADMIN: the whole company), plus the users
 * who can be picked as a delegate (name and role only).
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  const isAdmin = session.role === "ADMIN";
  const [delegations, users] = await Promise.all([
    db.approvalDelegation.findMany({
      where: { companyId: session.companyId, ...(isAdmin ? {} : { OR: [{ fromUserId: session.sub }, { toUserId: session.sub }] }) },
      orderBy: [{ endsOn: "desc" }, { createdAt: "desc" }],
      take: 300,
    }),
    db.user.findMany({ where: { companyId: session.companyId, isActive: true, role: { not: "CONTRACTOR" } }, select: { id: true, role: true, email: true, employee: { select: { firstName: true, lastName: true } } }, orderBy: { email: "asc" } }),
  ]);
  const people = await approvalPeople(session.companyId, delegations.flatMap((d) => [d.fromUserId, d.toUserId]));
  return Response.json({
    viewer: { userId: session.sub, role: session.role },
    today: (await companyToday(db, session.companyId)).toISOString().slice(0, 10),
    delegations: delegations.map((d) => ({ ...d, moduleLabel: d.module ? approvalModuleLabel(d.module) : "All modules" })),
    people,
    users: users.map((u) => ({ id: u.id, role: u.role, name: [u.employee?.firstName, u.employee?.lastName].filter(Boolean).join(" ").trim() || u.email })),
    modules: APPROVAL_MODULE_LIST,
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid delegation"));
  const body = parsed.data;
  const fromUserId = body.fromUserId ?? session.sub;
  if (fromUserId !== session.sub && session.role !== "ADMIN") return jsonError("You can only delegate your own approvals", 403);
  if (fromUserId === body.toUserId) return jsonError("Choose someone other than the person delegating");
  const startsOn = parseDateOnly(body.startsOn)!;
  const endsOn = parseDateOnly(body.endsOn)!;
  if (endsOn < startsOn) return jsonError("The end date cannot be before the start date");
  if (endsOn < (await companyToday(db, session.companyId))) return jsonError("The delegation would already be over");
  if ((endsOn.getTime() - startsOn.getTime()) / 86_400_000 > 366) return jsonError("A delegation can last at most one year");
  const moduleKey = body.module ?? null;

  const [from, to] = await Promise.all([
    db.user.findFirst({ where: { id: fromUserId, companyId: session.companyId, role: { not: "CONTRACTOR" } }, select: { id: true } }),
    db.user.findFirst({ where: { id: body.toUserId, companyId: session.companyId, isActive: true, role: { not: "CONTRACTOR" } }, select: { id: true } }),
  ]);
  if (!from) return jsonError("User not found", 404);
  if (!to) return jsonError("Choose an active user of this company as the delegate");

  const delegation = await db.$transaction(async (tx) => {
    // Serialise delegations of one user so two overlapping ones cannot both pass the check.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${fromUserId} FOR UPDATE`;
    const overlap = await tx.approvalDelegation.findFirst({
      where: {
        companyId: session.companyId, fromUserId, startsOn: { lte: endsOn }, endsOn: { gte: startsOn },
        // "All modules" overlaps every module, and every module overlaps "all".
        ...(moduleKey ? { OR: [{ module: null }, { module: moduleKey }] } : {}),
      },
      select: { id: true },
    });
    if (overlap) throw new ApiError(409, "These dates overlap an existing delegation for the same module");
    const created = await tx.approvalDelegation.create({ data: { companyId: session.companyId, fromUserId, toUserId: body.toUserId, module: moduleKey, startsOn, endsOn, reason: body.reason || null } });
    await notifyUsers(tx, [body.toUserId], {
      type: "APPROVAL",
      title: "Approvals delegated to you",
      body: `${moduleKey ? approvalModuleLabel(moduleKey) : "All modules"} · ${body.startsOn} to ${body.endsOn}`,
      link: "/approvals",
    });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPROVAL_DELEGATION_CREATED", entity: "ApprovalDelegation", entityId: created.id, meta: { fromUserId, toUserId: body.toUserId, module: moduleKey, startsOn: body.startsOn, endsOn: body.endsOn } }, tx);
    return created;
  });
  return Response.json({ delegation }, { status: 201 });
});

/** Remove a delegation: the person who delegated, or an ADMIN. */
export const DELETE = handle(async (req) => {
  const session = await requireAuth();
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Delegation id is required");
  const delegation = await db.approvalDelegation.findFirst({ where: { id, companyId: session.companyId } });
  if (!delegation) return jsonError("Delegation not found", 404);
  if (delegation.fromUserId !== session.sub && session.role !== "ADMIN") return jsonError("Only the person who delegated or an administrator can remove this", 403);
  await db.$transaction(async (tx) => {
    await tx.approvalDelegation.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPROVAL_DELEGATION_DELETED", entity: "ApprovalDelegation", entityId: id, meta: { fromUserId: delegation.fromUserId, toUserId: delegation.toUserId, module: delegation.module } }, tx);
  });
  return Response.json({ ok: true });
});
