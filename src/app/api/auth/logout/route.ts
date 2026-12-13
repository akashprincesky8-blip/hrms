import { NextResponse } from "next/server";
import { getPunchSession, SESSION_COOKIE, TERMINAL_COOKIE } from "@/lib/auth";
import { handle } from "@/lib/api";
import { writeAudit } from "@/lib/audit";
import { logError } from "@/lib/logger";

export const POST = handle(async (req: Request) => {
  // `?scope=terminal` ends only the shared terminal's punch session: "Done —
  // next person" must not also sign out an HR user in the same browser.
  // Without a scope both cookies are cleared, so a full sign-out on the
  // terminal never leaves a punch session open for the next person.
  const terminalOnly = new URL(req.url).searchParams.get("scope") === "terminal";
  const claims = await getPunchSession().catch(() => null);
  const session = terminalOnly && claims?.loginMethod !== "code" ? null : claims;
  if (session) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOGOUT", entity: "User", entityId: session.sub, meta: terminalOnly ? { scope: "terminal" } : undefined }).catch((error) => logError("logout-audit", error));
  }
  const res = NextResponse.json({ ok: true });
  if (!terminalOnly) res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  res.cookies.set(TERMINAL_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  return res;
});
