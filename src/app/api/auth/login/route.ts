import { NextResponse } from "next/server";
import { z } from "zod";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { signSession, SESSION_COOKIE } from "@/lib/auth";
import { handle, jsonError } from "@/lib/api";
import { clientIp } from "@/lib/ratelimit";
import { sharedRateLimit } from "@/lib/ratelimit-server";

const bodySchema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

const LOGIN_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const LOGIN_MAX_ATTEMPTS = 10; // per email+IP inside the window

export const POST = handle(async (req: Request) => {
  const body = bodySchema.safeParse(await req.json().catch(() => null));
  if (!body.success) return jsonError("Email and password are required");

  // Brute-force protection: 10 failed-capable attempts per email+IP / 5 min
  const key = `login:${body.data.email.toLowerCase()}|${clientIp(req)}`;
  const limit = await sharedRateLimit(key, LOGIN_MAX_ATTEMPTS, LOGIN_WINDOW_MS);
  if (!limit.allowed) {
    return Response.json(
      { error: `Too many sign-in attempts. Try again in ${limit.retryAfterSeconds}s.` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds) } }
    );
  }

  const user = await db.user.findUnique({
    where: { email: body.data.email.toLowerCase() },
    include: { employee: true },
  });
  if (!user || !user.isActive) return jsonError("Invalid email or password", 401);

  const ok = await bcrypt.compare(body.data.password, user.passwordHash);
  if (!ok) return jsonError("Invalid email or password", 401);

  await db.user.update({ where: { id: user.id }, data: { lastLoginAt: new Date() } });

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
