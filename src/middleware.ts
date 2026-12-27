import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";
import { sessionSecret } from "@/lib/session-secret";
import { publicUrl } from "@/lib/public-origin";

const SESSION_COOKIE = "nupurhrms_session";

/**
 * Pages whose data APIs refuse some roles. Sending those roles to the
 * dashboard avoids half-rendered pages full of 403 errors; the APIs remain
 * the real authorization boundary (roles are re-checked there on every call).
 */
const PAGE_ROLES: [prefix: string, roles: string[]][] = [
  ["/tasks", ["ADMIN", "HR"]],
  // attendance.correct and devices.manage default to ADMIN/HR (src/lib/permissions.ts).
  ["/attendance/corrections", ["ADMIN", "HR"]],
  ["/attendance/devices", ["ADMIN", "HR"]],
  // Lock work is HR's (prepare), the department's (verify) and the admin's (approve).
  ["/attendance/lock", ["ADMIN", "HR", "MANAGER"]],
  ["/settlements", ["ADMIN", "HR"]],
  ["/compensation", ["ADMIN", "HR"]],
  ["/payroll/structures", ["ADMIN", "HR"]],
  ["/payroll/holds", ["ADMIN", "HR"]],
  ["/payroll/increments", ["ADMIN", "HR", "MANAGER"]],
  ["/payroll", ["ADMIN", "HR", "MANAGER", "EMPLOYEE"]],
  ["/tax/register", ["ADMIN", "HR"]],
  ["/contractors", ["ADMIN", "HR"]],
  ["/recruitment", ["ADMIN", "HR", "MANAGER"]],
  ["/alerts", ["ADMIN", "HR"]],
  ["/control-tower", ["ADMIN", "HR"]],
  ["/safety", ["ADMIN", "HR", "MANAGER", "EMPLOYEE"]],
  ["/performance/cycles", ["ADMIN", "HR"]],
  ["/employees", ["ADMIN", "HR", "MANAGER"]],
  ["/reports", ["ADMIN", "HR", "MANAGER"]],
  ["/invoices", ["ADMIN", "HR", "MANAGER"]],
  ["/compliance", ["ADMIN", "HR"]],
  // More specific settings pages first: the first matching prefix wins.
  ["/settings/permissions", ["ADMIN"]],
  ["/settings/approvals", ["ADMIN"]],
  ["/settings/plants", ["ADMIN", "HR"]],
  ["/settings/letters", ["ADMIN", "HR"]],
  ["/settings/scheduler", ["ADMIN"]],
  ["/settings", ["ADMIN", "HR", "MANAGER"]],
];

async function sessionClaims(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return null;
  try {
    return (await jwtVerify(token, sessionSecret(), { algorithms: ["HS256"], audience: "hrms:session" })).payload;
  } catch {
    return null;
  }
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  // Platform pages use a separate cookie and enforce fresh authorization in
  // their server page and APIs; tenant sessions never grant platform access.
  if (pathname === "/platform" || pathname.startsWith("/platform/")) return NextResponse.next();
  // The office kiosk is a shared door device: it is activated with a device key
  // and punches on behalf of employees, so it must load without a user session.
  // Every kiosk API re-authenticates the device key on its own.
  if (pathname === "/clock" || pathname.startsWith("/clock/")) return NextResponse.next();
  // The shared attendance terminal is the app for employees without a phone:
  // code + PIN sign-in lives on the page itself and every API it calls
  // authorises the resulting punch-only session.
  if (pathname === "/attendance-app" || pathname.startsWith("/attendance-app/")) return NextResponse.next();
  const claims = await sessionClaims(req);

  if (pathname === "/login") {
    // The app layout sends a signed-but-revoked session here (password reset,
    // deactivation, PIN reissue). Drop the stale cookie instead of bouncing
    // back to the dashboard, which would loop forever.
    if (req.nextUrl.searchParams.get("expired") === "1") {
      const res = NextResponse.next();
      res.cookies.set(SESSION_COOKIE, "", { httpOnly: true, path: "/", maxAge: 0 });
      return res;
    }
    if (claims) return NextResponse.redirect(publicUrl(claims.mustChangePassword ? "/change-password" : "/dashboard", req.url));
    return NextResponse.next();
  }

  if (!claims) {
    if (pathname === "/") return NextResponse.next();
    const loginUrl = publicUrl("/login", req.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }
  // A code + PIN session (shared terminal) may only punch. It is not a login
  // for the HRMS: send it back to the terminal, never to the dashboard.
  if (claims.loginMethod === "code" && pathname !== "/change-password") {
    const terminalUrl = publicUrl("/attendance-app", req.url);
    return NextResponse.redirect(terminalUrl);
  }
  if (claims.mustChangePassword && pathname !== "/change-password") {
    return NextResponse.redirect(publicUrl("/change-password", req.url));
  }
  // A labour-provider login (`CONTRACTOR`) has one destination: its own portal.
  // Everything else is off-limits at the edge; the APIs refuse it as well.
  if (claims.role === "CONTRACTOR") {
    if (pathname === "/supplier" || pathname.startsWith("/supplier/") || pathname === "/change-password") return NextResponse.next();
    return NextResponse.redirect(publicUrl("/supplier", req.url));
  }
  if (pathname === "/supplier" || pathname.startsWith("/supplier/")) {
    return NextResponse.redirect(publicUrl("/dashboard", req.url));
  }
  const rule = PAGE_ROLES.find(([prefix]) => pathname === prefix || pathname.startsWith(`${prefix}/`));
  if (rule && !rule[1].includes(String(claims.role))) {
    return NextResponse.redirect(publicUrl("/dashboard", req.url));
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!api|clock/sw.js|clock/manifest.webmanifest|_next/static|_next/image|favicon.ico|sw.js|manifest.json|offline.html|robots.txt|icons/|vendor/|face-models/).*)"],
};
