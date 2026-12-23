import { z } from "zod";
import type { PermissionScope, Role } from "@prisma/client";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth, issueMessage } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import {
  PERMISSIONS, PERMISSION_KEYS, ROLES, SCOPES, type Permission, allowedScopes, defaultScope, isLocked, isPermission, requirePermission, resolveScope,
} from "@/lib/permissions";

/**
 * Role permission matrix.
 *
 * `GET` → the catalogue (grouped), each role's default and effective scope,
 *        and which cells the company has overridden. Needs permissions.manage.
 * `PUT` `{changes: [{role, permission, scope | null}]}` → set overrides; a
 *        null scope (or the default value) resets the cell to its default.
 *        ADMIN only, with permissions.manage. The administrator's own
 *        permissions.manage can never be lowered (lock-out guard).
 */

async function matrix(companyId: string) {
  const rows = await db.rolePermission.findMany({ where: { companyId }, select: { role: true, permission: true, scope: true } });
  const stored = new Map(rows.map((row) => [`${row.role}:${row.permission}`, row.scope]));
  return PERMISSION_KEYS.map((key) => {
    const def = PERMISSIONS[key];
    const defaults = {} as Record<Role, PermissionScope>;
    const effective = {} as Record<Role, PermissionScope>;
    const overridden = {} as Record<Role, boolean>;
    const allowed = {} as Record<Role, PermissionScope[]>;
    for (const role of ROLES) {
      defaults[role] = defaultScope(role, key);
      effective[role] = resolveScope(role, key, stored.get(`${role}:${key}`));
      overridden[role] = effective[role] !== defaults[role];
      allowed[role] = allowedScopes(role, key);
    }
    return { key, label: def.label, group: def.group, description: def.description ?? null, defaults, effective, overridden, allowed, locked: ROLES.filter((role) => isLocked(role, key)) };
  });
}

export const GET = handle(async () => {
  const session = await requireAuth();
  await requirePermission(session, "permissions.manage", "COMPANY");
  return Response.json({ roles: ROLES, scopes: SCOPES, permissions: await matrix(session.companyId), canEdit: session.role === "ADMIN" });
});

const putSchema = z.object({
  changes: z.array(z.object({
    role: z.enum(ROLES),
    permission: z.string().min(1).max(80),
    scope: z.enum(SCOPES).nullable(),
  })).min(1).max(1000),
});

export const PUT = handle(async (req: Request) => {
  const session = await requireAuth(["ADMIN"]);
  await requirePermission(session, "permissions.manage", "COMPANY");
  const parsed = putSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Send the role, permission and scope to change"));
  const changes = new Map<string, { role: Role; permission: Permission; scope: PermissionScope | null }>();
  for (const change of parsed.data.changes) {
    if (!isPermission(change.permission)) return jsonError(`Unknown permission ${change.permission}`);
    if (change.scope && isLocked(change.role, change.permission) && change.scope !== defaultScope(change.role, change.permission)) {
      return jsonError("Administrators always keep Manage role permissions, so no one is locked out");
    }
    if (change.scope && !allowedScopes(change.role, change.permission).includes(change.scope)) {
      return jsonError(`${change.scope} is not a valid scope for ${change.role} on ${PERMISSIONS[change.permission].label}`);
    }
    changes.set(`${change.role}:${change.permission}`, { role: change.role, permission: change.permission, scope: change.scope });
  }

  const result = await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`permissions:${session.companyId}`}))`;
    const rows = await tx.rolePermission.findMany({ where: { companyId: session.companyId }, select: { role: true, permission: true, scope: true } });
    const stored = new Map(rows.map((row) => [`${row.role}:${row.permission}`, row.scope]));
    const diff: { role: Role; permission: string; before: PermissionScope; after: PermissionScope }[] = [];
    for (const { role, permission, scope } of changes.values()) {
      const before = resolveScope(role, permission, stored.get(`${role}:${permission}`));
      const fallback = defaultScope(role, permission);
      const target = scope ?? fallback;
      const where = { companyId_role_permission: { companyId: session.companyId, role, permission } };
      // Only real overrides are stored: a cell back at its default has no row.
      if (target === fallback || isLocked(role, permission)) {
        if (stored.has(`${role}:${permission}`)) await tx.rolePermission.delete({ where });
      } else {
        await tx.rolePermission.upsert({ where, create: { companyId: session.companyId, role, permission, scope: target, updatedById: session.sub }, update: { scope: target, updatedById: session.sub } });
      }
      if (before !== target) diff.push({ role, permission, before, after: target });
    }
    if (diff.length) {
      await writeAudit({ companyId: session.companyId, userId: session.sub, action: "PERMISSIONS_UPDATED", entity: "RolePermission", meta: { changes: diff } }, tx);
    }
    return diff;
  });
  return Response.json({ changed: result.length, changes: result, permissions: await matrix(session.companyId) });
});
