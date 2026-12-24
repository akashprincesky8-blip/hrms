import { z } from "zod";
import type { Prisma } from "@prisma/client";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { notifyUsers } from "@/lib/notify";
import { DELEGATE_ROLES, POLICY_MODULE_LIST, approvalModuleLabel, approvalPeople, companyToday, isApprovalModule } from "@/lib/approvals";
import { permissionScope, requirePermission } from "@/lib/permissions";
import { approverEmployeeWhere, plantIdsFor } from "@/lib/plant-scope";
import { parseDateOnly } from "@/lib/utils";

const dateOnly = z.string().refine((value) => parseDateOnly(value) != null, "Use a valid date (YYYY-MM-DD)");
const createSchema = z.object({
  /** Needs approvals.policies.manage (ADMIN): delegate someone else's approvals. Default: my own. */
  fromUserId: z.string().min(1).optional(),
  toUserId: z.string().min(1),
  /** Null or omitted = every module. */
  module: z.string().refine(isApprovalModule, "Choose a module from the list").nullish(),
  startsOn: dateOnly,
  endsOn: dateOnly,
  reason: z.string().trim().max(500).optional(),
});

type Session = Awaited<ReturnType<typeof requireAuth>>;

/**
 * Whole-company view and delegating for others: approvals.policies.manage
 * (default ADMIN only), and never for a user limited to some plants.
 */
async function managesAll(session: Session): Promise<boolean> {
  return (await permissionScope(session, "approvals.policies.manage")) !== "NONE" && !(await plantIdsFor(session));
}

/**
 * Who the session may hand approvals to: active ADMIN / HR / MANAGER logins
 * (approver roles only) of the company that the session can already see.
 * With the whole-company right: everyone. Otherwise the employees in the
 * session's approver scope (approverEmployeeWhere: a manager's own team, a
 * plant-limited user's plants, an unrestricted HR user the company) plus the
 * session's own reporting manager, so a manager can always hand over upwards.
 */
function delegateWhere(session: Session, all: boolean, scope: Prisma.EmployeeWhereInput, ownManagerId: string | null): Prisma.UserWhereInput {
  const base: Prisma.UserWhereInput = { companyId: session.companyId, isActive: true, role: { in: [...DELEGATE_ROLES] } };
  if (all) return base;
  const unrestricted = Object.keys(scope).length === 0 && session.role !== "MANAGER";
  if (unrestricted) return base;
  return {
    ...base,
    OR: [
      { employee: { is: { AND: [{ companyId: session.companyId }, scope] } } },
      ...(ownManagerId ? [{ employee: { is: { id: ownManagerId, companyId: session.companyId } } }] : []),
    ],
  };
}

async function candidates(session: Session, all: boolean) {
  const [scope, me] = await Promise.all([
    approverEmployeeWhere(session),
    session.employeeId ? db.employee.findFirst({ where: { id: session.employeeId, companyId: session.companyId }, select: { managerId: true } }) : null,
  ]);
  return delegateWhere(session, all, scope, me?.managerId ?? null);
}

const display = (u: { id: string; role: string; email: string; employee: { firstName: string; lastName: string } | null }) =>
  ({ id: u.id, role: u.role, name: [u.employee?.firstName, u.employee?.lastName].filter(Boolean).join(" ").trim() || u.email });
const userSelect = { id: true, role: true, email: true, employee: { select: { firstName: true, lastName: true } } } as const;

/**
 * Delegations I gave or received (whole-company right: every delegation),
 * plus who I may pick as a delegate (name and role only, within my scope) when
 * I hold approvals.delegate. `fromUsers` (whole-company right only) lists
 * whose approvals can be delegated.
 */
export const GET = handle(async () => {
  const session = await requireAuth();
  const all = await managesAll(session);
  const canDelegate = (await permissionScope(session, "approvals.delegate")) !== "NONE" || all;
  const [delegations, users, fromUsers] = await Promise.all([
    db.approvalDelegation.findMany({
      where: { companyId: session.companyId, ...(all ? {} : { OR: [{ fromUserId: session.sub }, { toUserId: session.sub }] }) },
      orderBy: [{ endsOn: "desc" }, { createdAt: "desc" }],
      take: 300,
    }),
    canDelegate ? db.user.findMany({ where: await candidates(session, all), select: userSelect, orderBy: { email: "asc" } }) : [],
    all ? db.user.findMany({ where: { companyId: session.companyId, isActive: true, role: { not: "CONTRACTOR" } }, select: userSelect, orderBy: { email: "asc" } }) : [],
  ]);
  const people = await approvalPeople(session.companyId, delegations.flatMap((d) => [d.fromUserId, d.toUserId]));
  return Response.json({
    viewer: { userId: session.sub, role: session.role, canDelegate, manageAll: all },
    today: (await companyToday(db, session.companyId)).toISOString().slice(0, 10),
    delegations: delegations.map((d) => ({ ...d, moduleLabel: d.module ? approvalModuleLabel(d.module) : "All modules" })),
    people,
    users: users.filter((u) => u.id !== session.sub || all).map(display),
    fromUsers: fromUsers.map(display),
    modules: POLICY_MODULE_LIST,
  });
});

export const POST = handle(async (req) => {
  const session = await requireAuth();
  const parsed = createSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid delegation"));
  const body = parsed.data;
  const fromUserId = body.fromUserId ?? session.sub;
  const all = await managesAll(session);
  if (fromUserId !== session.sub) {
    if (!all) return jsonError("You can only delegate your own approvals", 403);
  } else if (!all) {
    await requirePermission(session, "approvals.delegate");
  }
  if (fromUserId === body.toUserId) return jsonError("Choose someone other than the person delegating");
  const startsOn = parseDateOnly(body.startsOn)!;
  const endsOn = parseDateOnly(body.endsOn)!;
  if (endsOn < startsOn) return jsonError("The end date cannot be before the start date");
  if (endsOn < (await companyToday(db, session.companyId))) return jsonError("The delegation would already be over");
  if ((endsOn.getTime() - startsOn.getTime()) / 86_400_000 > 366) return jsonError("A delegation can last at most one year");
  const moduleKey = body.module ?? null;

  const [from, to] = await Promise.all([
    db.user.findFirst({ where: { id: fromUserId, companyId: session.companyId, role: { not: "CONTRACTOR" } }, select: { id: true } }),
    db.user.findFirst({ where: { AND: [{ id: body.toUserId }, await candidates(session, all)] }, select: { id: true } }),
  ]);
  if (!from) return jsonError("User not found", 404);
  if (!to) return jsonError("Choose an active administrator, HR user or manager you work with as the delegate");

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

/** Remove a delegation: the person who delegated, or a user with the whole-company right. */
export const DELETE = handle(async (req) => {
  const session = await requireAuth();
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return jsonError("Delegation id is required");
  const delegation = await db.approvalDelegation.findFirst({ where: { id, companyId: session.companyId } });
  if (!delegation) return jsonError("Delegation not found", 404);
  if (delegation.fromUserId !== session.sub && !(await managesAll(session))) return jsonError("Only the person who delegated or an administrator can remove this", 403);
  await db.$transaction(async (tx) => {
    await tx.approvalDelegation.delete({ where: { id } });
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "APPROVAL_DELEGATION_DELETED", entity: "ApprovalDelegation", entityId: id, meta: { fromUserId: delegation.fromUserId, toUserId: delegation.toUserId, module: delegation.module } }, tx);
  });
  return Response.json({ ok: true });
});
