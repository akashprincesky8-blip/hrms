import bcrypt from "bcryptjs";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/lib/db";
import { handle, jsonError, requireAuth } from "@/lib/api";
import { SESSION_COOKIE, signSession } from "@/lib/auth";
import { writeAudit } from "@/lib/audit";

const schema = z.object({
  currentPassword: z.string().min(1),
  newPassword: z.string().min(12).max(128)
    .regex(/[a-z]/, "Password needs a lowercase letter")
    .regex(/[A-Z]/, "Password needs an uppercase letter")
    .regex(/\d/, "Password needs a number"),
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth(undefined, { allowPasswordChange: true });
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(parsed.error.issues[0]?.message || "Invalid password");
  if (parsed.data.currentPassword === parsed.data.newPassword) return jsonError("Choose a different password");

  const user = await db.user.findUnique({ where: { id: session.sub }, include: { employee: true } });
  if (!user || !(await bcrypt.compare(parsed.data.currentPassword, user.passwordHash))) {
    return jsonError("Current password is incorrect", 401);
  }
  const passwordHash = await bcrypt.hash(parsed.data.newPassword, 12);
  await db.user.update({ where: { id: user.id }, data: { passwordHash, mustChangePassword: false } });
  await writeAudit({ companyId: user.companyId, userId: user.id, action: "PASSWORD_CHANGED", entity: "User", entityId: user.id });

  const token = await signSession({ ...session, mustChangePassword: false });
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
