import { NextResponse } from "next/server";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { applySessionCookie, signSession } from "@/lib/auth";
import { ApiError, handle, jsonError } from "@/lib/api";
import { readJson } from "@/lib/body";
import { clientIp, loginDelayMs, LOGIN_FAILURE_BUDGET } from "@/lib/ratelimit";
import { releaseRateLimit, sharedRateLimit } from "@/lib/ratelimit-server";
import { writeAudit } from "@/lib/audit";

const bodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const LOGIN_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const LOGIN_MAX_PER_IP = 10; // failed attempts per email+source
const LOGIN_MAX_PER_EMAIL = 50; // failed attempts per email across all sources (distributed brake)

// Hash of a random dummy password at the production cost factor. Unknown or
// inactive accounts are compared against this so response timing does not
// reveal whether an email is registered/active.
const DUMMY_PASSWORD_HASH = "$2a$12$IpEUn6NXB/ndQMXfo/doTuXqTsrOMZhmZJSnGDZkk1gUF5ebVRyP2";

/** Failure counters are only ever read against the budgets, never capped. */
const UNCAPPED = Number.MAX_SAFE_INTEGER;
const companyFailKey = (companyId: string) => `login-fail-company:${companyId}`;
const GLOBAL_FAIL_KEY = "login-fail-global";

/** True when this budget's failures in the window reached its limit (read only). */
async function overBudget(key: string, limit: number) {
  return !(await sharedRateLimit(key, limit, LOGIN_FAILURE_BUDGET.windowMs, { consume: false })).allowed;
}

/** Count one failed sign-in against the company (when known) and global budgets. */
async function recordFailure(companyId: string | undefined) {
  await Promise.all([
    sharedRateLimit(GLOBAL_FAIL_KEY, UNCAPPED, LOGIN_FAILURE_BUDGET.windowMs),
    companyId ? sharedRateLimit(companyFailKey(companyId), UNCAPPED, LOGIN_FAILURE_BUDGET.windowMs) : Promise.resolve(),
  ]);
}

export const POST = handle(async (req: Request) => {
  // Unauthenticated: never buffer more than a small body.
  const raw = await readJson(req, 16 * 1024).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 413) throw error;
    return null;
  });
  const body = bodySchema.safeParse(raw);
  if (!body.success) return jsonError("Email and password are required");

  const email = body.data.email.toLowerCase();
  const ipKey = `login:${email}|${clientIp(req)}`;
  const emailKey = `login-email:${email}`;

  // Reserve before the expensive password check so concurrent attempts cannot
  // all pass a stale read. Successful attempts return their reservation.
  const [ipLimit, emailLimit] = await Promise.all([
    sharedRateLimit(ipKey, LOGIN_MAX_PER_IP, LOGIN_WINDOW_MS),
    sharedRateLimit(emailKey, LOGIN_MAX_PER_EMAIL, LOGIN_WINDOW_MS),
  ]);
  if (!ipLimit.allowed || !emailLimit.allowed) {
    await Promise.all([
      ipLimit.allowed ? releaseRateLimit(ipKey, ipLimit.windowStart) : Promise.resolve(),
      emailLimit.allowed ? releaseRateLimit(emailKey, emailLimit.windowStart) : Promise.resolve(),
    ]);
    const retryAfterSeconds = Math.max(ipLimit.retryAfterSeconds ?? 0, emailLimit.retryAfterSeconds ?? 0, 1);
    return Response.json(
      { error: `Too many sign-in attempts. Try again in ${retryAfterSeconds}s.` },
      { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } }
    );
  }

  const user = await db.user.findUnique({
    where: { email },
    include: { employee: true, company: { select: { isSuspended: true } } },
  });

  // Spraying across many accounts never trips the per-email limits, so a
  // company-wide and a global failure budget slow every attempt down once
  // they are spent, and repeated failures on one email slow it down further.
  // Nothing here locks an account: the right password still signs in, it
  // just waits a few seconds while an attack is under way.
  const [companyBusy, globalBusy] = await Promise.all([
    user ? overBudget(companyFailKey(user.companyId), LOGIN_FAILURE_BUDGET.perCompany) : Promise.resolve(false),
    overBudget(GLOBAL_FAIL_KEY, LOGIN_FAILURE_BUDGET.global),
  ]);
  const delay = loginDelayMs({
    recentEmailFailures: Math.max(0, LOGIN_MAX_PER_EMAIL - emailLimit.remaining - 1),
    companyOverBudget: companyBusy,
    globalOverBudget: globalBusy,
  });
  if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));

  const passwordOk = await bcrypt.compare(
    body.data.password,
    user?.isActive ? user.passwordHash : DUMMY_PASSWORD_HASH,
  );
  if (!user?.isActive || !passwordOk) {
    await recordFailure(user?.companyId);
    return jsonError("Invalid email or password", 401);
  }
  // Only someone who knows the password learns the organization is suspended.
  if (user.company?.isSuspended) return jsonError("Your organization's access is suspended. Contact your administrator or Nypun support.", 403);

  await Promise.all([releaseRateLimit(ipKey, ipLimit.windowStart), releaseRateLimit(emailKey, emailLimit.windowStart)]);
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
    await writeAudit({ companyId: user.companyId, userId: user.id, action: "LOGIN_SUCCESS", entity: "User", entityId: user.id }, tx);
  });

  const name = user.employee
    ? `${user.employee.firstName} ${user.employee.lastName}`
    : user.email;

  const token = await signSession({
    sub: user.id,
    email: user.email,
    role: user.role,
    companyId: user.companyId,
    employeeId: user.employee?.id,
    name,
    mustChangePassword: user.mustChangePassword,
    tokenVersion: user.tokenVersion,
    loginMethod: "password",
  });

  const res = NextResponse.json({
    user: { id: user.id, email: user.email, role: user.role, name, employeeId: user.employee?.id, mustChangePassword: user.mustChangePassword },
  });
  return applySessionCookie(res, token);
});
