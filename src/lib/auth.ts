import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { db } from "./db";
import { sessionSecret } from "./session-secret";
import type { Role } from "@prisma/client";

export const SESSION_COOKIE = "nupurhrms_session";

export interface SessionPayload {
  sub: string;
  email: string;
  role: Role;
  companyId: string;
  employeeId?: string;
  name: string;
  mustChangePassword?: boolean;
  /** User.tokenVersion at issue time; bumped on password change/reset/deactivation. */
  tokenVersion?: number;
  /** Display name of the tenant company (fresh sessions only; never signed into the cookie). */
  companyName?: string;
}

export async function signSession(payload: SessionPayload): Promise<string> {
  // Display-only fields are re-read on every request; keep them out of the token.
  const { companyName: _companyName, ...claims } = payload;
  void _companyName;
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(sessionSecret());
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, sessionSecret());
    return payload as unknown as SessionPayload;
  } catch {
    return null;
  }
}

/** Verify the signed cookie only. Authorization must use getFreshSession/requireAuth. */
export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  return token ? verifySessionToken(token) : null;
}

/** Re-read role, company, employee link and active status on every authorized request. */
export async function getFreshSession(): Promise<SessionPayload | null> {
  const claims = await getSession();
  if (!claims) return null;
  const user = await db.user.findUnique({
    where: { id: claims.sub },
    include: { employee: true, company: { select: { isSuspended: true, name: true } } },
  });
  if (!user?.isActive || user.company?.isSuspended) return null;
  // Tokens issued before a password change/reset (or deactivation) carry an
  // older tokenVersion and stop verifying here. Tokens minted before this
  // column existed have no version claim and count as version 0.
  if ((claims.tokenVersion ?? 0) !== user.tokenVersion) return null;
  return {
    sub: user.id,
    email: user.email,
    role: user.role,
    companyId: user.companyId,
    employeeId: user.employee?.id,
    name: user.employee ? `${user.employee.firstName} ${user.employee.lastName}` : user.email,
    mustChangePassword: user.mustChangePassword,
    tokenVersion: user.tokenVersion,
    companyName: user.company?.name,
  };
}
