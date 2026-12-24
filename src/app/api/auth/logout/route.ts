import { NextResponse } from "next/server";
import { getPunchSession, getSession, SESSION_COOKIE, TERMINAL_COOKIE } from "@/lib/auth";
import { handle } from "@/lib/api";
import { db } from "@/lib/db";
import { writeAudit } from "@/lib/audit";
import { logError } from "@/lib/logger";

/**
 * Sign out.
 *
 * A full sign-out also revokes the session token itself: the user's
 * tokenVersion is bumped, so a copied cookie stops working at once instead of
 * living out its 7 days. That also signs the same user out of their other
 * browsers and phones (the same thing a password change does); it is the
 * simplest complete revocation and an acceptable cost for a manual sign-out.
 *
 * `?scope=terminal` ends only the shared terminal's punch session: "Done -
 * next person" must not also sign out an HR user in the same browser, nor the
 * worker's own phone. Terminal sessions are already bound to the PIN, so they
 * never touch tokenVersion.
 */
export const POST = handle(async (req: Request) => {
  // Without a scope both cookies are cleared, so a full sign-out on the
  // terminal never leaves a punch session open for the next person.
  const terminalOnly = new URL(req.url).searchParams.get("scope") === "terminal";
  const claims = await getPunchSession().catch(() => null);
  const session = terminalOnly && claims?.loginMethod !== "code" ? null : claims;
  if (!terminalOnly) {
    const web = await getSession().catch(() => null);
    // Only a token that is still live may revoke: a stale copied cookie
    // cannot be replayed to sign the user out of their current sessions.
    if (web) {
      await db.user.updateMany({ where: { id: web.sub, tokenVersion: web.tokenVersion ?? 0 }, data: { tokenVersion: { increment: 1 } } })
        .catch((error) => logError("logout-revoke", error));
    }
  }
  if (session) {
    await writeAudit({ companyId: session.companyId, userId: session.sub, action: "LOGOUT", entity: "User", entityId: session.sub, meta: terminalOnly ? { scope: "terminal" } : undefined }).catch((error) => logError("logout-audit", error));
  }
  const res = NextResponse.json({ ok: true });
  if (!terminalOnly) res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  res.cookies.set(TERMINAL_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
  return res;
});
