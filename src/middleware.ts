import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { sessionSecret } from "@/lib/session-secret";

const SESSION_COOKIE = "nupurhrms_session";

/**
 * Pages whose data APIs refuse some roles. Sending those roles to the
 * dashboard avoids half-rendered pages full of 403 errors; the APIs remain
 * the real authorization boundary (roles are re-checked there on every call).
 */
const PAGE_ROLES: [prefix: string, roles: string[]][] = [
  ["/employees", ["ADMIN", "HR", "MANAGER"]],
  ["/reports", ["ADMIN", "HR", "MANAGER"]],
  ["/invoices", ["ADMIN", "HR", "MANAGER"]],
  ["/settings", ["ADMIN", "HR", "MANAGER"]],
];

async function sessionClaims(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  try {
    return (await jwtVerify(token, sessionSecret())).payload;
  } catch {
    return null;
  }
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // Platform pages use a separate cookie and enforce fresh authorization in
  // their server page and APIs; tenant sessions never grant platform access.
  if (pathname === "/platform" || pathname.startsWith("/platform/")) return NextResponse.next();
  const claims = await sessionClaims(req);

  if (pathname === "/login") {
    if (claims) return NextResponse.redirect(new URL(claims.mustChangePassword ? "/change-password" : "/dashboard", req.url));
    return NextResponse.next();
  }

  if (!claims) {
    if (pathname === "/") return NextResponse.next();
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }
  if (claims.mustChangePassword && pathname !== "/change-password") {
    return NextResponse.redirect(new URL("/change-password", req.url));
  }
  const rule = PAGE_ROLES.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  if (rule && !rule[1].includes(String(claims.role))) {
    return NextResponse.redirect(new URL("/dashboard", req.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!api|_next/static|_next/image|favicon.ico|sw.js|manifest.json|icons).*)"],
};
