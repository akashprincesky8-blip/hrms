import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { ApiError, handle, jsonError, requireAuth, issueMessage } from "@/lib/api";
import { readJson } from "@/lib/body";
import { SESSION_COOKIE, signSession } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";
import { sharedRateLimit } from "@/lib/ratelimit-server";

const schema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(12).max(128)
    .regex(/[a-z]/, "Password needs a lowercase letter")
    .regex(/[A-Z]/, "Password needs an uppercase letter")
    .regex(/\d/, "Password needs a number"),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(undefined, { allowPasswordChange: true });
  const raw = await readJson(req, 16 * 1024).catch((error: unknown) => {
    if (error instanceof ApiError && error.status === 413) throw error;
    return null;
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid password"));
  if (parsed.data.currentPassword === parsed.data.newPassword) return jsonError("Choose a different password");

  // Throttle current-password guessing from a stolen session.
  const limit = await sharedRateLimit(`pwchange:${session.sub}`, 5, 15 * 60 * 1000);
  if (!limit.allowed) {
    return Response.json(
      { error: `Too many password attempts. Try again in ${limit.retryAfterSeconds}s.` },
      { status: 429, headers: { "Retry-After": String(limit.retryAfterSeconds ?? 900) } },
    );
  }

  const user = await db.user.findUnique({ where: { id: session.sub }, include: { employee: true } });
  if (!user || !(await bcrypt.compare(parsed.data.currentPassword, user.passwordHash))) {
    return jsonError("Current password is incorrect", 401);
  }
  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  // Bumping tokenVersion revokes every other outstanding session for this user.
  const nextTokenVersion = (user.tokenVersion ?? 0) + 1;
  await db.$transaction(async (tx) => {
    await tx.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false, tokenVersion: nextTokenVersion } });
    await writeAudit({ companyId: user.companyId, userId: user.id, action: "PASSWORD_CHANGED", entity: "User", entityId: user.id }, tx);
  });

  const token = await signSession({ ...session, mustChangePassword: false, tokenVersion: nextTokenVersion });
  const response = NextResponse.json({ ok: true });
  response.cookies.set(SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: 60 * 60 * 24 * 7,
    secure: process.env.NODE_ENV === "production",
  });
  return response;
});
