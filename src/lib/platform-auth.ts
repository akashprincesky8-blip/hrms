import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { db } from "@/lib/db";
import { sessionSecret } from "@/lib/session-secret";
import { ApiError } from "@/lib/errors";

export const PLATFORM_COOKIE = "nupurhrms_platform_session";

export async function signPlatformSession(admin: { id: string; tokenVersion: number }) {
  return new SignJWT({ kind: "platform", version: admin.tokenVersion })
    .setProtectedHeader({ alg: "HS256" }).setSubject(admin.id).setIssuedAt().setExpirationTime("8h").sign(sessionSecret());
}

export async function getPlatformAdmin() {
  const token = (await cookies()).get(PLATFORM_COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, sessionSecret());
    if (payload.kind !== "platform" || !payload.sub || typeof payload.version !== "number") return null;
    const admin = await db.platformAdmin.findUnique({ where: { id: payload.sub }, select: { id: true, email: true, name: true, isActive: true, tokenVersion: true } });
    if (!admin?.isActive || admin.tokenVersion !== payload.version) return null;
    return admin;
  } catch { return null; }
}

export async function requirePlatformAdmin() {
  const admin = await getPlatformAdmin();
  if (!admin) throw new ApiError(401, "Platform sign-in required");
  return admin;
}
