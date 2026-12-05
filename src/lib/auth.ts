import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { db } from "./db";
import type { Role } from "@prisma/client";

export const SESSION_COOKIE = "nupurhrms_session";

const secret = new TextEncoder().encode(
  process.env.SESSION_SECRET || "nupurhrms-dev-secret-change-in-production"
);

export interface SessionPayload {
  sub: string; // user id
  email: string;
  role: Role;
  companyId: string;
  employeeId?: string;
  name: string;
}

export async function signSession(payload: SessionPayload): Promise<string> {
  return new SignJWT({ ...payload })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(secret);
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, secret);
    return payload as unknown as SessionPayload;
  } catch {
    return null;
  }
}

/** Read the session from cookies (server components / route handlers). */
export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  return verifySessionToken(token);
}

/** Load the fresh user record (checks isActive). */
export async function getSessionUser() {
  const session = await getSession();
  if (!session) return null;
  const user = await db.user.findUnique({
    where: { id: session.sub },
    include: { employee: true },
  });
  if (!user || !user.isActive) return null;
  return user;
}
