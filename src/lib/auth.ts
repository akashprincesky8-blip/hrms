import { SignJWT, jwtVerify } from "jose";
import { cookies, headers } from "next/headers";
import { NextResponse } from "next/server";
import { db } from "./db";
import { sessionSecret } from "./session-secret";
import type { Role } from "@prisma/client";

export const SESSION_COOKIE = "nupurhrms_session";

/**
 * Cookie a shared attendance terminal (`/attendance-app`) uses when an employee
 * signs in with code + PIN. It is a *separate* cookie from the normal session so
 * that a punched employee never replaces — or is blocked by — an HR person's
 * signed-in browser, and a punch session can never be mistaken for a login.
 */
export const TERMINAL_COOKIE = "nupurhrms_terminal";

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
  /**
   * How this session signed in. `code` sessions come from the shared attendance
   * terminal (/attendance-app) and may only punch — the HRMS itself still needs
   * a password. Absent means a normal password sign-in.
   */
  loginMethod?: "password" | "code";
  /** Employee code, for the terminal to greet the worker without a lookup. */
  employeeCode?: string;
  /** Labour provider a `CONTRACTOR` login belongs to (one provider per login). */
  contractorId?: string;
}

export async function signSession(payload: SessionPayload): Promise<string> {
  // Display-only fields are re-read on every request; keep them out of the token.
  const { companyName: _companyName, ...claims } = payload;
  void _companyName;
  return new SignJWT({ ...claims })
    .setProtectedHeader({ alg: "HS256" })
    .setAudience(payload.loginMethod === "code" ? "hrms:terminal" : "hrms:session")
    .setIssuedAt()
    .setExpirationTime(payload.loginMethod === "code" ? "12h" : "7d")
    .sign(sessionSecret());
}

export interface SessionCookieOptions {
  /** Shorter lifetime for shared-terminal sessions. */
  maxAgeSeconds?: number;
}

export const DEFAULT_SESSION_MAX_AGE = 60 * 60 * 24 * 7;

/** Attach the signed session to a response (single place for cookie flags). */
export function applySessionCookie(response: NextResponse, token: string, options: SessionCookieOptions = {}) {
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: options.maxAgeSeconds ?? DEFAULT_SESSION_MAX_AGE,
    secure: process.env.NODE_ENV === "production",
  });
  return response;
}

/** Signed token pair for the short-lived "prove it is you" step. */
export async function signTerminalChallenge(payload: { employeeId: string; companyId: string; exp: number }) {
  return new SignJWT({ ...payload, purpose: "TERMINAL_CHALLENGE" })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("3m")
    .sign(sessionSecret());
}

export async function verifyTerminalChallenge(token: string) {
  try {
    const { payload } = await jwtVerify(token, sessionSecret());
    const p = payload as unknown as { purpose?: string; employeeId?: string; companyId?: string; exp?: number };
    if (p.purpose !== "TERMINAL_CHALLENGE" || !p.employeeId || !p.companyId || (p.exp ?? 0) * 1000 < Date.now()) return null;
    return p as { employeeId: string; companyId: string; exp: number };
  } catch {
    return null;
  }
}

export async function verifySessionToken(token: string): Promise<SessionPayload | null> {
  try {
    const { payload } = await jwtVerify(token, sessionSecret(), { algorithms: ["HS256"] });
    const audience = payload.loginMethod === "code" ? "hrms:terminal" : "hrms:session";
    if (payload.aud !== audience || typeof payload.sub !== "string" ||
        typeof payload.companyId !== "string" ||
        (payload.loginMethod !== undefined && !["password", "code"].includes(String(payload.loginMethod)))) return null;
    return payload as unknown as SessionPayload;
  } catch {
    return null;
  }
}

/** Verify the signed cookie only. Authorization must use getFreshSession/requireAuth. */
export async function getSession(): Promise<SessionPayload | null> {
  const store = await cookies();
  const token = store.get(SESSION_COOKIE)?.value;
  const claims = token ? await verifySessionToken(token) : null;
  return claims?.loginMethod === "code" ? null : claims;
}

/** Header the shared terminal page (/attendance-app) sends on every API call. */
export const TERMINAL_HEADER = "x-nypun-terminal";

/**
 * The session that authorises *attendance only*. The terminal cookie counts only
 * for requests made by the terminal page itself (TERMINAL_HEADER): an employee
 * signing in at /attendance-app in a browser where HR is also signed in must
 * never turn HR's own HRMS pages into that employee's. Everything else uses the
 * normal session. Used solely by the punch APIs and the terminal page, whose
 * server render passes `terminalPage` (a page navigation sends no header).
 */
export async function getPunchSession(options?: { terminalPage?: boolean }): Promise<SessionPayload | null> {
  const store = await cookies();
  const terminal = store.get(TERMINAL_COOKIE)?.value;
  // The terminal page's own server render (a navigation) carries no custom header.
  const fromTerminal = options?.terminalPage === true || (await headers()).get(TERMINAL_HEADER) === "1";
  if (terminal && fromTerminal) {
    const claims = await verifySessionToken(terminal);
    if (claims?.loginMethod === "code") return claims;
  }
  return getSession();
}

/** Display name of a provider login; called only for the CONTRACTOR role. */
async function contractorName(contractorId: string) {
  const contractor = await db.contractor.findUnique({ where: { id: contractorId }, select: { name: true } });
  return contractor?.name ?? null;
}

/** Re-read role, company, employee link and active status on every authorized request. */
export async function getFreshSession(cookieName: string = SESSION_COOKIE): Promise<SessionPayload | null> {
  const store = await cookies();
  const raw = store.get(cookieName)?.value;
  const claims = raw ? await verifySessionToken(raw) : null;
  if (!claims) return null;
  if (cookieName === TERMINAL_COOKIE ? claims.loginMethod !== "code" : claims.loginMethod === "code") return null;
  const user = await db.user.findUnique({
    where: { id: claims.sub },
    include: {
      employee: true,
      company: { select: { isSuspended: true, name: true } },
      // A supplier login must not keep working after its provider is removed.
      contractorAccount: { select: { id: true } },
    },
  });
  if (!user?.isActive || user.company?.isSuspended) return null;
  // A labour-provider login without a live provider record is a dangling
  // credential: refuse it rather than open an empty portal.
  if (user.role === "CONTRACTOR" && !user.contractorAccount) return null;
  // Tokens issued before a password change/reset (or deactivation) carry an
  // older tokenVersion and stop verifying here. Tokens minted before this
  // column existed have no version claim and count as version 0.
  if ((claims.tokenVersion ?? 0) !== user.tokenVersion) return null;
  // A terminal (code + PIN) session lives only as long as the PIN it was
  // opened with. PIN changes don't touch tokenVersion, so they never sign the
  // employee out of the web or mobile app.
  if (claims.loginMethod === "code") {
    const issuedAt = (claims as { iat?: number }).iat;
    if (!user.pinHash || !user.pinSetAt || !issuedAt || issuedAt * 1000 + 999 < user.pinSetAt.getTime()) return null;
  }
  return {
    sub: user.id,
    email: user.email,
    role: user.role,
    companyId: user.companyId,
    employeeId: user.employee?.id,
    name: user.employee
      ? `${user.employee.firstName} ${user.employee.lastName}`
      : user.contractorAccount?.id
        ? (await contractorName(user.contractorAccount.id)) ?? user.email
        : user.email,
    contractorId: user.contractorAccount?.id,
    mustChangePassword: user.mustChangePassword,
    tokenVersion: user.tokenVersion,
    companyName: user.company?.name,
    loginMethod: claims.loginMethod,
    employeeCode: user.employee?.employeeCode,
  };
}
