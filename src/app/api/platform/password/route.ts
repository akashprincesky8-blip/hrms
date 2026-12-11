import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { PLATFORM_COOKIE, requirePlatformAdmin, signPlatformSession } from "@/lib/platform-auth";
import { sharedRateLimit } from "@/lib/ratelimit-server";
import { NextResponse } from "next/server";
const schema = z.object({ currentPassword: z.string().min(1).max(128), newPassword: z.string().min(12).max(128).regex(/[a-z]/).regex(/[A-Z]/).regex(/\d/) });
export const POST = handle(async req => {
  const actor = await requirePlatformAdmin();
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("New password must have at least 12 characters, uppercase, lowercase and a number");
  if (parsed.data.currentPassword === parsed.data.newPassword) return jsonError("Choose a different password");
  const rate = await sharedRateLimit(`platform-password:${actor.id}`, 5, 15 * 60_000);
  if (!rate.allowed) return jsonError("Too many attempts; try later", 429);
  const current = await db.platformAdmin.findUnique({ where: { id: actor.id } });
  if (!current || !(await bcrypt.compare(parsed.data.currentPassword, current.passwordHash))) return jsonError("Current password is incorrect", 401);
  const hash = await bcrypt.hash(parsed.data.newPassword, 12);
  const updated = await db.$transaction(async tx => {
    // Compare the previous hash to prevent racing password changes.
    const result = await tx.platformAdmin.updateMany({ where: { id: actor.id, passwordHash: current.passwordHash, tokenVersion: current.tokenVersion }, data: { passwordHash: hash, tokenVersion: { increment: 1 } } });
    if (result.count !== 1) throw new ApiError(409, "Password changed concurrently; sign in again");
    const admin = await tx.platformAdmin.findUniqueOrThrow({ where: { id: actor.id } });
    await tx.platformAuditLog.create({ data: { adminId: actor.id, action: "PASSWORD_CHANGED" } });
    return admin;
  });
  const response = NextResponse.json({ ok: true });
  response.cookies.set(PLATFORM_COOKIE, await signPlatformSession(updated), { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 8 * 3600 });
  return response;
});
