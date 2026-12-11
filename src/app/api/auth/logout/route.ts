import { NextResponse } from "next/server";
import { getFreshSession, SESSION_COOKIE } from "@/lib/auth";
import { handle } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { logError } from "@/lib/logger";

export const POST = handle(async () => {
  const session = await getFreshSession().catch(() => null);
  if (session) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOGOUT", entity: "User", entityId: session.sub }).catch((error) => logError("logout-audit", error));
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  return res;
});
