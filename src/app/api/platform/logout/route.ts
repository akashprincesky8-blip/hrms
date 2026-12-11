import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { handle } from "@/lib/api";
import { getPlatformAdmin, PLATFORM_COOKIE } from "@/lib/platform-auth";
export const POST = handle(async () => {
  const actor = await getPlatformAdmin();
  if (actor) await db.$transaction(async tx => {
    // Revoke the signed token, not just the browser cookie.
    await tx.platformAdmin.update({ where: { id: actor.id }, data: { tokenVersion: { increment: 1 } } });
    await tx.platformAuditLog.create({ data: { adminId: actor.id, action: "LOGOUT" } });
  });
  const res = NextResponse.json({ ok: true });
  res.cookies.set(PLATFORM_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
  return res;
});
