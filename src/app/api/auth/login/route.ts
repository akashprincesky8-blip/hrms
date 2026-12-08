import { NextResponse } from "next/server";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { signSession, SESSION_COOKIE } from "@/lib/auth";
import { handle, jsonError } from "@/lib/api";
import { clientIp } from "@/lib/ratelimit";
import { sharedRateLimit } from "@/lib/ratelimit-server";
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

export const POST = handle(async (req: Request) => {
  const body = bodySchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return jsonError("Email and password are required");

  const email = body.data.email.toLowerCase();
  const ipKey = `login:${email}|${clientIp(req)}`;
  const emailKey = `login-email:${email}`;

  // Peek first: only failed attempts consume quota, so a legitimate user
  // behind a shared/NAT address is not locked out by successful sign-ins,
  // and one source cannot trivially exhaust the per-email budget alone.
  const [ipLimit, emailLimit] = await Promise.all([
    sharedRateLimit(ipKey, LOGIN_MAX_PER_IP, LOGIN_WINDOW_MS, { consume: false }),
    sharedRateLimit(emailKey, LOGIN_MAX_PER_EMAIL, LOGIN_WINDOW_MS, { consume: false }),
  ]);
  if (!ipLimit.allowed || !emailLimit.allowed) {
    const retryAfterSeconds = Math.max(ipLimit.retryAfterSeconds ?? 0, emailLimit.retryAfterSeconds ?? 0, 1);
    return Response.json(
      { error: `Too many sign-in attempts. Try again in ${retryAfterSeconds}s.` },
      { status: 429, headers: { "Retry-After": String(retryAfterSeconds) } }
    );
  }

  const user = await db.user.findUnique({
    where: { email },
    include: { employee: true },
  });

  const passwordOk = await bcrypt.compare(
    body.data.password,
    user?.isActive ? user.passwordHash : DUMMY_PASSWORD_HASH,
  );
  if (!user?.isActive || !passwordOk) {
    await Promise.all([
      sharedRateLimit(ipKey, LOGIN_MAX_PER_IP, LOGIN_WINDOW_MS),
      sharedRateLimit(emailKey, LOGIN_MAX_PER_EMAIL, LOGIN_WINDOW_MS),
    ]);
    return jsonError("Invalid email or password", 401);
  }

  await sharedRateLimit(ipKey, LOGIN_MAX_PER_IP, LOGIN_WINDOW_MS);
  await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });
  await writeAudit({ companyId: user.companyId, userId: user.id, action: "LOGIN_SUCCESS", entity: "User", entityId: user.id });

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
  });

  const res = NextResponse.json({
    user: { id: user.id, email: user.email, role: user.role, name, employeeId: user.employee?.id, mustChangePassword: user.mustChangePassword },
  });
  res.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
    secure: process.env.NODE_ENV === "production",
  });
  return res;
});
