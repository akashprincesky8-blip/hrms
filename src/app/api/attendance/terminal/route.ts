import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError } from "@/lib/api";
import { signSession, signTerminalChallenge, TERMINAL_COOKIE, verifyTerminalChallenge } from "@/lib/auth";
import { NextResponse } from "next/server";
import { trustedClientIp, type RateLimitResult } from "@/lib/ratelimit";
import { releaseRateLimit, sharedRateLimit } from "@/lib/ratelimit-server";
import { writeAudit } from "@/lib/audit";
import { logError } from "@/lib/logger";
import { authenticateDevice } from "@/lib/kiosk";
import { readBodyOrNull, reportBurst } from "@/lib/kiosk-guard";

/**
 * Shared attendance terminal sign-in.
 *
 * A worker in a factory or on a site often has no smartphone — and many have no
 * personal email either. The attendance terminal (`/attendance-app`, one phone
 * or tablet kept at the office/gate) lets them punch in and out with an
 * **employee code + PIN** instead of an email + password:
 *
 *   Step 1 (`action: "identify"`)  code + PIN → a 3-minute signed challenge that
 *                                  names only that employee.
 *   Step 2 (`action: "sign-in"`)   the challenge → a real, scoped session
 *                                  (`loginMethod: "code"`) that can punch but
 *                                  nothing else. The cookie lasts 15 minutes
 *                                  and the terminal screen ends it seconds
 *                                  after the punch (or when left idle).
 *
 * Security notes:
 *  - PINs are hashed with the same bcrypt cost as passwords and are only
 *    created by an Admin/HR through `/api/users/pins` (never self-chosen
 *    without an initial secret).
 *  - Failures are throttled per employee code, per (code, client), per source
 *    address and per company (a budget for the whole company, so spraying
 *    one common PIN across many codes is stopped too). An unknown code still
 *    runs a bcrypt compare so response timing says nothing about which codes
 *    exist.
 *  - A terminal that sends its company code (or a registered device key)
 *    only ever matches employees of that company.
 *  - New PINs have at least 6 digits; older 4- and 5-digit PINs keep working
 *    until reset, and the terminal tells the worker to ask HR for a new one.
 *  - An employee with no PIN set gets a clear message; they can still use the
 *    face kiosk (`/clock`) instead of creating a secret at the terminal.
 */
const DUMMY_PIN_HASH = "$2a$12$IpEUn6NXB/ndQMXfo/doTuXqTsrOMZhmZJSnGDZkk1gUF5ebVRyP2";
const WINDOW_MS = 5 * 60 * 1000;
const MAX_PER_IDENTITY = 8; // failed PIN attempts per employee code
const MAX_PER_IP = 60; // failed attempts from one terminal address
/** Failed attempts for one code from one client (address, device, or company code). */
const MAX_PER_CODE_CLIENT = 5;
const CODE_CLIENT_WINDOW_MS = 15 * 60 * 1000;
/** Failed PIN attempts across a whole company before its terminal sign-in pauses. */
const MAX_COMPANY_FAILURES = 50;
const COMPANY_WINDOW_MS = 15 * 60 * 1000;
/** PINs shorter than this still work but should be reset (new PINs are 6+). */
const MIN_NEW_PIN_LENGTH = 6;
const MAX_BODY_BYTES = 4 * 1024;
// A shared device: the punch session is for one walk-up, not a shift. The
// browser drops the cookie after 15 minutes even if the screen was closed or
// lost power before its own auto sign-out ran.
const TERMINAL_SESSION_MAX_AGE = 15 * 60;

const schema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("identify"),
    code: z.string().trim().min(1).max(40),
    pin: z.string().trim().min(4).max(12),
    /** Optional company code of this terminal: the lookup is then limited to that company. */
    companyCode: z.string().trim().min(1).max(40).optional(),
  }),
  z.object({ action: z.literal("sign-in"), challenge: z.string().min(10) }),
]);

const normalizeCode = (code: string) => code.trim().toUpperCase();

export const POST = handle(async (req: Request) => {
  const parsed = schema.safeParse(await readBodyOrNull(req, MAX_BODY_BYTES));
  if (!parsed.success) return jsonError("Enter your employee code and PIN");

  if (parsed.data.action === "sign-in") {
    const claims = await verifyTerminalChallenge(parsed.data.challenge);
    if (!claims) return jsonError("That took too long. Enter your code and PIN again.", 401);
    await requireActiveClaims(claims.employeeId, claims.companyId);
    const token = await signSessionInto(claims.employeeId, claims.companyId);
    // A dedicated cookie: an employee punching here never touches (or is
    // blocked by) a colleague's normal HRMS session in the same browser.
    const response = NextResponse.json({ user: token.user });
    response.cookies.set(TERMINAL_COOKIE, token.token, {
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      maxAge: TERMINAL_SESSION_MAX_AGE,
      secure: process.env.NODE_ENV === "production",
    });
    return response;
  }

  const code = normalizeCode(parsed.data.code);
  // Optional binding of this terminal to one company: a registered device key
  // and/or the company code. An unknown company code or device key matches
  // nobody (same answer as a wrong PIN).
  const scope = await terminalScope(req, parsed.data.companyCode);
  // Only failures count: each reservation is returned on a correct PIN, so a
  // busy shift change never locks the terminal. The per-address bucket is
  // used only behind a trusted proxy (otherwise every caller shares it).
  const ip = trustedClientIp(req);
  const client = ip ? `ip:${ip}` : scope.deviceId ? `dev:${scope.deviceId}` : scope.companyId ? `co:${scope.companyId}` : "anon";
  const identityKey = `terminal-pin:${code}`;
  const codeClientKey = `terminal-pin-client:${code}:${client}`;
  const ipKey = ip ? `terminal-ip:${ip}` : null;
  const notLimited = (max: number) => Promise.resolve({ allowed: true, remaining: max } as RateLimitResult);
  const [identityLimit, codeClientLimit, ipLimit] = await Promise.all([
    sharedRateLimit(identityKey, MAX_PER_IDENTITY, WINDOW_MS),
    sharedRateLimit(codeClientKey, MAX_PER_CODE_CLIENT, CODE_CLIENT_WINDOW_MS),
    ipKey ? sharedRateLimit(ipKey, MAX_PER_IP, WINDOW_MS) : notLimited(MAX_PER_IP),
  ]);
  const releaseAll = (extra: { key: string; windowStart?: Date }[] = []) => Promise.all([
    releaseRateLimit(identityKey, identityLimit.windowStart),
    releaseRateLimit(codeClientKey, codeClientLimit.windowStart),
    ipKey ? releaseRateLimit(ipKey, ipLimit.windowStart) : Promise.resolve(),
    ...extra.map((r) => releaseRateLimit(r.key, r.windowStart)),
  ]);
  if (!identityLimit.allowed || !codeClientLimit.allowed || !ipLimit.allowed) {
    const retryAfter = Math.max(identityLimit.retryAfterSeconds ?? 0, codeClientLimit.retryAfterSeconds ?? 0, ipLimit.retryAfterSeconds ?? 0, 1);
    return tooMany(`Too many attempts. Ask HR to reset your PIN, or try again in ${retryAfter}s.`, retryAfter);
  }

  // Codes are unique per company, not globally, so without a company scope
  // resolve across tenants and require a single unambiguous match. The PIN
  // decides which one it is, so a duplicated code can never open another
  // company's records.
  const candidates = scope.none ? [] : await db.user.findMany({
    where: {
      isActive: true,
      pinHash: { not: null },
      ...(scope.companyId ? { companyId: scope.companyId } : {}),
      employee: { employeeCode: code, status: { in: ["ACTIVE", "ON_LEAVE"] } },
      company: { isSuspended: false },
    },
    select: { id: true, pinHash: true, companyId: true, employee: { select: { id: true } } },
    take: 5,
  });

  // Per-company failure budget, reserved before any PIN is compared. A
  // company whose budget is spent is not tried at all until the window ends.
  const companyIds = [...new Set(candidates.map((c) => c.companyId))];
  const budgets = await Promise.all(companyIds.map(async (companyId) => ({
    companyId, key: `terminal-company:${companyId}`,
    limit: await sharedRateLimit(`terminal-company:${companyId}`, MAX_COMPANY_FAILURES, COMPANY_WINDOW_MS),
  })));
  const exhausted = new Set(budgets.filter((b) => !b.limit.allowed).map((b) => b.companyId));
  for (const b of budgets) {
    if (!b.limit.allowed || b.limit.remaining === 0) {
      await reportBurst(b.key, COMPANY_WINDOW_MS, {
        companyId: b.companyId, action: "TERMINAL_PIN_BURST", entity: "Company", entityId: b.companyId,
        meta: { failures: MAX_COMPANY_FAILURES, windowMinutes: COMPANY_WINDOW_MS / 60_000 },
        alertTitle: "Many wrong PINs on the attendance terminal",
        alertBody: `${MAX_COMPANY_FAILURES} wrong PIN attempts in ${COMPANY_WINDOW_MS / 60_000} minutes. Terminal sign-in is paused for a few minutes; check who is using the terminal.`,
      });
    }
  }
  const tryable = candidates.filter((c) => !exhausted.has(c.companyId));
  if (candidates.length && !tryable.length) {
    await releaseAll();
    const retryAfter = Math.max(1, ...budgets.map((b) => b.limit.retryAfterSeconds ?? 0));
    return tooMany(`Terminal sign-in is paused after many wrong PINs. Try again in ${retryAfter}s or ask HR.`, retryAfter);
  }

  let matched: (typeof candidates)[number] | null = null;
  for (const candidate of tryable) {
    if (candidate.pinHash && (await bcrypt.compare(parsed.data.pin, candidate.pinHash))) {
      matched = candidate;
      break;
    }
  }
  if (!matched) {
    // Same cost as a real check: an unknown code is indistinguishable by timing.
    if (!tryable.length) await bcrypt.compare(parsed.data.pin, DUMMY_PIN_HASH);
    await writeAudit({
      companyId: candidates[0]?.companyId,
      userId: candidates[0]?.id,
      action: "TERMINAL_PIN_FAILED",
      entity: "User",
      entityId: candidates[0]?.id,
      meta: { code, source: "attendance-terminal", scoped: !!scope.companyId },
    }).catch((error) => logError("audit", error, { action: "TERMINAL_PIN_FAILED" }));
    return jsonError("Employee code or PIN is incorrect. Ask HR if you have not received a PIN.", 401);
  }
  if (!matched.employee) return jsonError("No employee profile is linked to this login", 400);
  await releaseAll(budgets.filter((b) => b.limit.allowed).map((b) => ({ key: b.key, windowStart: b.limit.windowStart })));

  const challenge = await signTerminalChallenge({
    employeeId: matched.employee.id,
    companyId: matched.companyId,
    exp: Math.floor(Date.now() / 1000) + 180,
  });
  const employee = await db.employee.findUniqueOrThrow({
    where: { id: matched.employee.id },
    select: { employeeCode: true, firstName: true, lastName: true },
  });
  return Response.json({
    challenge,
    employee: { code: employee.employeeCode, name: `${employee.firstName} ${employee.lastName}` },
    // Older short PINs keep working; the terminal asks the worker to get a new one.
    ...(parsed.data.pin.length < MIN_NEW_PIN_LENGTH ? { pinUpgrade: true, notice: `Your PIN is shorter than ${MIN_NEW_PIN_LENGTH} digits. Ask HR for a new ${MIN_NEW_PIN_LENGTH}-digit PIN.` } : {}),
  });
});

function tooMany(error: string, retryAfter: number) {
  return Response.json({ error }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
}

/**
 * Company this terminal is bound to, when it says so: a registered device key
 * (`x-device-key`) and/or `companyCode`. `none` = the binding names no real
 * company (or the two disagree), so nobody can match.
 */
async function terminalScope(req: Request, companyCode?: string): Promise<{ companyId: string | null; deviceId: string | null; none: boolean }> {
  let deviceCompany: string | null = null;
  let deviceId: string | null = null;
  if (req.headers.get("x-device-key")) {
    const device = await authenticateDevice(req).catch(() => null);
    if (!device) return { companyId: null, deviceId: null, none: true };
    deviceCompany = device.companyId;
    deviceId = device.id;
  }
  let codeCompany: string | null = null;
  if (companyCode) {
    const company = await db.company.findFirst({ where: { code: { equals: companyCode.trim(), mode: "insensitive" } }, select: { id: true } });
    if (!company) return { companyId: null, deviceId, none: true };
    codeCompany = company.id;
  }
  if (deviceCompany && codeCompany && deviceCompany !== codeCompany) return { companyId: null, deviceId, none: true };
  return { companyId: deviceCompany ?? codeCompany, deviceId, none: false };
}

/** The session must still be valid at the moment the challenge is redeemed. */
async function requireActiveClaims(employeeId: string, companyId: string) {
  const employee = await db.employee.findFirst({
    where: { id: employeeId, companyId, status: { in: ["ACTIVE", "ON_LEAVE"] }, user: { isActive: true, pinHash: { not: null } } },
    select: { id: true },
  });
  if (!employee) throw new ApiError(403, "Your PIN access was disabled. Ask HR.");
}

async function signSessionInto(employeeId: string, companyId: string) {
  const user = await db.user.findFirstOrThrow({
    where: { companyId, employee: { is: { id: employeeId } }, isActive: true },
    include: { employee: true },
  });
  const name = user.employee ? `${user.employee.firstName} ${user.employee.lastName}` : user.email;
  const token = await signSession({
    sub: user.id,
    email: user.email,
    role: user.role,
    companyId: user.companyId,
    employeeId: user.employee?.id,
    name,
    // A code session never unlocks HRMS pages or unrelated APIs.
    mustChangePassword: false,
    tokenVersion: user.tokenVersion,
    loginMethod: "code",
    employeeCode: user.employee?.employeeCode,
  });
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await writeAudit({ companyId, userId: user.id, action: "TERMINAL_LOGIN", entity: "User", entityId: user.id }, tx);
  });
  return {
    token,
    user: { id: user.id, name, employeeId: user.employee?.id, employeeCode: user.employee?.employeeCode, loginMethod: "code" as const },
  };
}
