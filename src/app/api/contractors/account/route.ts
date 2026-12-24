import { randomBytes } from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, issueMessage, jsonError, requireAuth } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { requireModule } from "@/lib/modules";
import { requirePermission } from "@/lib/permissions";

/**
 * Labour-provider logins (HR side).
 *
 * HR creates one login per provider. The provider signs in with its own email
 * and password and lands in a portal that shows **only its own workers** — the
 * roster, their attendance for a month and the supplier invoice raised against
 * it. Employee salary figures are never sent to a provider.
 *
 * The one-time password is returned exactly once; only its bcrypt hash is
 * stored, and changing or removing it revokes any open provider session.
 *
 * Access: contractors.manage (default ADMIN and HR). Listing needs any grant;
 * creating, resetting, disabling and removing a login need the COMPANY scope.
 */
async function loginManager(min: "PLANT" | "COMPANY") {
  const session = await requireAuth();
  await requirePermission(session, "contractors.manage", min);
  return session;
}
export const GET = handle(async (req: Request) => {
  const { companyId } = await loginManager("PLANT");
  await requireModule(companyId);
  const url = new URL(req.url);
  const contractorId = url.searchParams.get("id");
  const contractors = await db.contractor.findMany({
    where: { companyId, ...(contractorId ? { id: contractorId } : {}) },
    orderBy: { name: "asc" },
    select: {
      id: true, name: true, isActive: true,
      user: { select: { id: true, email: true, isActive: true, lastLoginAt: true } },
      _count: { select: { workers: true } },
    },
  });
  return Response.json({ contractors });
});

const mutation = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), id: z.string().min(1), email: z.string().trim().email().max(254) }),
  z.object({ action: z.literal("reset"), id: z.string().min(1) }),
  z.object({ action: z.literal("revoke"), id: z.string().min(1) }),
]);

export const POST = handle(async (req: Request) => {
  const { companyId, sub } = await loginManager("COMPANY");
  await requireModule(companyId);
  const parsed = mutation.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Check the provider and email address"));
  const input = parsed.data;
  if (input.action === "revoke") return jsonError("Use PATCH to revoke access");

  const contractor = await db.contractor.findFirst({
    where: { id: input.id, companyId },
    select: { id: true, name: true, isActive: true, userId: true },
  });
  if (!contractor) return jsonError("Contractor not found", 404);
  if (!contractor.isActive) return jsonError("Activate the provider before giving it a login", 409);

  if (input.action === "create" && contractor.userId) return jsonError("This provider already has a login. Reset its password instead.", 409);
  const email = input.action === "create" ? input.email.toLowerCase() : null;
  if (email) {
    const taken = await db.user.findUnique({ where: { email }, select: { id: true } });
    if (taken) return jsonError("This email already belongs to another login", 409);
  }

  const temporaryPassword = `Cl!${randomBytes(12).toString("base64url")}`;
  const passwordHash = await bcrypt.hash(temporaryPassword, 12);

  const result = await db.$transaction(async (tx) => {
    if (input.action === "create") {
      const user = await tx.user.create({
        data: {
          companyId,
          email: email!,
          passwordHash,
          role: "CONTRACTOR",
          // The provider chooses its own password at first sign-in; HR never
          // keeps a readable copy.
          mustChangePassword: true,
        },
        select: { id: true, email: true },
      });
      await tx.contractor.update({ where: { id: contractor.id }, data: { userId: user.id } });
      await writeAudit({ companyId, userId: sub, action: "CONTRACTOR_LOGIN_CREATED", entity: "Contractor", entityId: contractor.id, meta: { userId: user.id, email: user.email } }, tx);
      return user;
    }
    // reset: rotate the password of the existing provider login
    const user = await tx.user.findFirst({ where: { id: contractor.userId ?? "", companyId, role: "CONTRACTOR" }, select: { id: true, email: true } });
    if (!user) throw new ApiError(404, "This provider has no login yet");
    await tx.user.update({
      where: { id: user.id },
      data: { passwordHash, mustChangePassword: true, isActive: true, tokenVersion: { increment: 1 } },
    });
    await writeAudit({ companyId, userId: sub, action: "CONTRACTOR_LOGIN_RESET", entity: "Contractor", entityId: contractor.id, meta: { userId: user.id } }, tx);
    return user;
  });

  return Response.json(
    { contractor: { id: contractor.id, name: contractor.name }, user: result, temporaryPassword, note: "Shown once. Share it with the provider over a trusted channel; they must change it at first sign-in." },
    { headers: { "Cache-Control": "no-store" } },
  );
});

export const PATCH = handle(async (req: Request) => {
  const { companyId, sub } = await loginManager("COMPANY");
  await requireModule(companyId);
  const parsed = z.object({ id: z.string().min(1), active: z.boolean() }).safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Choose the provider and whether access is active");
  const contractor = await db.contractor.findFirst({ where: { id: parsed.data.id, companyId }, select: { id: true, userId: true } });
  if (!contractor?.userId) return jsonError("This provider has no login", 404);
  await db.$transaction(async (tx) => {
    // Only ever the provider's own CONTRACTOR login of this company, never staff.
    const changed = await tx.user.updateMany({
      // Disabling revokes the token version too, so an open portal closes.
      where: { id: contractor.userId!, companyId, role: "CONTRACTOR" },
      data: { isActive: parsed.data.active, ...(parsed.data.active ? {} : { tokenVersion: { increment: 1 } }) },
    });
    if (!changed.count) throw new ApiError(404, "This provider has no login");
    await writeAudit({ companyId, userId: sub, action: parsed.data.active ? "CONTRACTOR_LOGIN_ENABLED" : "CONTRACTOR_LOGIN_DISABLED", entity: "Contractor", entityId: contractor.id }, tx);
  });
  return Response.json({ ok: true });
});

export const DELETE = handle(async (req: Request) => {
  const { companyId, sub } = await loginManager("COMPANY");
  await requireModule(companyId);
  const id = new URL(req.url).searchParams.get("id") ?? "";
  const contractor = await db.contractor.findFirst({ where: { id, companyId }, select: { id: true, userId: true } });
  if (!contractor) return jsonError("Contractor not found", 404);
  if (contractor.userId) {
    const userId = contractor.userId;
    await db.$transaction(async (tx) => {
      await tx.contractor.update({ where: { id: contractor.id }, data: { userId: null } });
      // Deactivated, not deleted: the audit trail keeps who had access.
      await tx.user.updateMany({ where: { id: userId, companyId, role: "CONTRACTOR" }, data: { isActive: false, tokenVersion: { increment: 1 } } });
      await writeAudit({ companyId, userId: sub, action: "CONTRACTOR_LOGIN_DELETED", entity: "Contractor", entityId: contractor.id, meta: { userId } }, tx);
    });
  }
  return Response.json({ ok: true });
});
