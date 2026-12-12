import { NextResponse } from "next/server";
import { getPunchSession, SESSION_COOKIE, TERMINAL_COOKIE } from "@/lib/auth";
import { handle } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { logError } from "@/lib/logger";

export const POST = handle(async () => {
  // Clears both cookies: an employee ending their turn on the shared terminal
  // must not leave a punch session open for the next person.
  const session = await getPunchSession().catch(() => null);
  if (session) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOGOUT", entity: "User", entityId: session.sub }).catch((error) => logError("logout-audit", error));
  }
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  res.cookies.set(TERMINAL_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  return res;
});
