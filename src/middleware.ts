import { NextResponse, type NextRequest } from "next/server";
import { jwtVerify } from "jose";

const SESSION_COOKIE = "nupurhrms_session";
const secret = new TextEncoder().encode(
  process.env.SESSION_SECRET || "nupurhrms-dev-secret-change-in-production"
);

async function hasValidSession(req: NextRequest): Promise<boolean> {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (!token) return false;
  try {
    await jwtVerify(token, secret);
    return true;
  } catch {
    return false;
  }
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;
  const authed = await hasValidSession(req);

  if (pathname === "/login") {
    if (authed) return NextResponse.redirect(new URL("/dashboard", req.url));
    return NextResponse.next();
  }

  if (!authed) {
    // "/" renders the sign-in screen itself; every other page redirects.
    if (pathname === "/") return NextResponse.next();
    const loginUrl = new URL("/login", req.url);
    loginUrl.searchParams.set("next", pathname);
    return NextResponse.redirect(loginUrl);
  }
  return NextResponse.next();
}

export const config = {
  matcher: [
    // all app pages (API routes enforce their own auth)
    "/((?!api|_next/static|_next/image|favicon.ico|sw.js|manifest.json|icons).*)",
  ],
};
