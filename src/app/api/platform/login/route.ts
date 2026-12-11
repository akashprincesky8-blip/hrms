import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { db } from "@/lib/db";
import { handle, jsonError } from "@/lib/api";
import { PLATFORM_COOKIE, signPlatformSession } from "@/lib/platform-auth";
import { clientIp } from "@/lib/ratelimit";
import { releaseRateLimit, sharedRateLimit } from "@/lib/ratelimit-server";
const schema = z.object({ email: z.string().trim().email().max(254), password: z.string().min(1).max(128) });
const dummy = "$2a$12$IpEUn6NXB/ndQMXfo/doTuXqTsrOMZhmZJSnGDZkk1gUF5ebVRyP2";
export const POST = handle(async (req: Request) => {
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError("Email and password are required");
  const email = parsed.data.email.toLowerCase();
  const ipKey = `platform-login:${email}|${clientIp(req)}`, emailKey = `platform-login-email:${email}`;
  const [ip, byEmail] = await Promise.all([sharedRateLimit(ipKey, 10, 300_000), sharedRateLimit(emailKey, 50, 300_000)]);
  if (!ip.allowed || !byEmail.allowed) {
    await Promise.all([ip.allowed ? releaseRateLimit(ipKey, ip.windowStart) : Promise.resolve(), byEmail.allowed ? releaseRateLimit(emailKey, byEmail.windowStart) : Promise.resolve()]);
    return jsonError("Too many sign-in attempts. Try again later.", 429);
  }
  const admin = await db.platformAdmin.findUnique({ where: { email } });
  const ok = await bcrypt.compare(parsed.data.password, admin?.isActive ? admin.passwordHash : dummy);
  if (!admin?.isActive || !ok) return jsonError("Invalid email or password", 401);
  await Promise.all([releaseRateLimit(ipKey, ip.windowStart), releaseRateLimit(emailKey, byEmail.windowStart)]);
  await db.platformAuditLog.create({ data: { adminId: admin.id, action: "LOGIN_SUCCESS" } });
  const res = NextResponse.json({ ok: true });
  res.cookies.set(PLATFORM_COOKIE, await signPlatformSession(admin), { httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", path: "/", maxAge: 8 * 3600 });
  return res;
});
