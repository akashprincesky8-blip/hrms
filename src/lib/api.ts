import { getFreshSession, getPunchSession, TERMINAL_COOKIE } from "./auth";
import { logError } from "./logger";
import { db } from "./db";
import { dispatchPendingPush } from "./push";
import type { Role } from "@prisma/client";

export { ApiError } from "./errors";
import { ApiError } from "./errors";

/**
 * Authenticate against the database so deactivation and role changes take effect
 * immediately.
 *
 * Sessions opened on the shared attendance terminal with an employee code + PIN
 * are *punch-only*: they never unlock HRMS pages or data APIs. Only handlers
 * that explicitly opt in with `allowCodeSession` accept them.
 */
export async function requireAuth(
  roles?: Role[],
  options?: { allowPasswordChange?: boolean; allowCodeSession?: boolean },
) {
  const session = options?.allowCodeSession ? await freshPunchSession() : await getFreshSession();
  if (!session) throw new ApiError(401, "Please sign in to continue");
  if (session.loginMethod === "code" && !options?.allowCodeSession) {
    throw new ApiError(403, "Terminal sessions may only record attendance");
  }
  if (session.mustChangePassword && !options?.allowPasswordChange) {
    throw new ApiError(403, "Change your temporary password before continuing");
  }
  if (roles?.length && !roles.includes(session.role)) {
    if (session.companyId) {
      const { writeAudit } = await import("./audit");
      await writeAudit({companyId:session.companyId,userId:session.sub,action:"ACCESS_DENIED",entity:"Permission",meta:{role:session.role,required:roles}})
        .catch(error => logError("audit",error,{action:"ACCESS_DENIED"}));
    }
    throw new ApiError(403, "You do not have permission for this action");
  }
  return session;
}

/**
 * Resolve a punch session from either cookie, then re-check the account against
 * the database exactly like a password session (active user, live token version,
 * company not suspended). Terminal sessions must not be able to skip that.
 */
async function freshPunchSession() {
  const claims = await getPunchSession();
  if (!claims) return null;
  const fresh = await getFreshSession(claims.loginMethod === "code" ? TERMINAL_COOKIE : undefined);
  return fresh && fresh.sub === claims.sub ? fresh : null;
}

type Handler<Ctx> = (req: Request, ctx: Ctx) => Promise<Response>;

/**
 * CSRF defense-in-depth for cookie-authenticated mutations. Modern browsers
 * send Sec-Fetch-Site (forgery-proof): reject cross-site mutations outright.
 * Older browsers without it fall back to comparing the Origin host against
 * the request/forwarded host. Non-browser clients send neither header and
 * are unaffected; SameSite=lax cookies remain the primary control.
 */
function originAllowed(req: Request): boolean {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return true;
  const fetchSite = req.headers.get("sec-fetch-site");
  if (fetchSite) return fetchSite !== "cross-site";
  const origin = req.headers.get("origin");
  if (!origin) return true;
  let originHost: string;
  try {
    originHost = new URL(origin).host;
  } catch {
    return false;
  }
  const forwardedHost = req.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  return originHost === req.headers.get("host") || (!!forwardedHost && originHost === forwardedHost);
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,80}$/;

/**
 * Run a write once per Idempotency-Key. The offline queue retries a request
 * whose response was lost; the repeat gets the stored first response instead
 * of creating a second leave request or claim. Server errors (5xx) are not
 * stored, so they can be retried.
 */
async function once(req: Request, key: string, run: () => Promise<Response>): Promise<Response> {
  const path = new URL(req.url).pathname;
  // Keys only need to outlive the offline queue's retry window.
  if (Math.random() < 0.02) await db.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 7 * 86400000) } } });
  try {
    await db.idempotencyKey.create({ data: { key, path } });
  } catch (error) {
    if ((error as { code?: string }).code !== "P2002") throw error;
    const seen = await db.idempotencyKey.findUnique({ where: { key } });
    if (!seen || seen.path !== path) return Response.json({ error: "This request key was already used" }, { status: 409 });
    if (seen.status == null) return Response.json({ error: "This request is still being processed" }, { status: 409 });
    return new Response(seen.body, { status: seen.status, headers: { "Content-Type": "application/json", "Idempotent-Replay": "true" } });
  }
  let response: Response;
  try {
    response = await run();
  } catch (error) {
    await db.idempotencyKey.deleteMany({ where: { key } });
    throw error;
  }
  if (response.status >= 500 || !(response.headers.get("content-type") ?? "").includes("json")) {
    await db.idempotencyKey.deleteMany({ where: { key } });
    return response;
  }
  const body = await response.clone().text();
  await db.idempotencyKey.update({ where: { key }, data: { status: response.status, body } });
  return response;
}

export function handle<Ctx = unknown>(fn: Handler<Ctx>) {
  return async (req: Request, ctx: Ctx): Promise<Response> => {
    try {
      if (!originAllowed(req)) return Response.json({ error: "Cross-origin request rejected" }, { status: 403 });
      if (req.method === "GET" || req.method === "HEAD") return await fn(req, ctx);
      const key = req.headers.get("idempotency-key");
      const response = key && IDEMPOTENCY_KEY.test(key) ? await once(req, key, () => fn(req, ctx)) : await fn(req, ctx);
      // Writes may have queued notifications: push them now that they committed.
      if (response.status < 400) void dispatchPendingPush();
      return response;
    } catch (err) {
      if (err instanceof Error && err.message.includes("HRMS_PAYROLL_PERIOD_LOCKED")) return Response.json({ error: "This payroll period is processing or completed" }, { status: 409 });
      // Raised by the attendance lock trigger (prisma/migrations/*_attendance_lock_guard).
      const lockedMonth = err instanceof Error ? /Attendance for (\d{4}-\d{2}) is locked/.exec(err.message)?.[1] : undefined;
      if (lockedMonth) return Response.json({ error: `Attendance for ${lockedMonth} is locked. Ask HR to request an unlock first.` }, { status: 409 });
      if (err instanceof ApiError) return Response.json({ error: err.message }, { status: err.status });
      const prismaCode = typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : undefined;
      if (prismaCode === "P2002") {
        // Name the clashing field(s), e.g. "code" or "title", minus the tenant key.
        const target = (err as { meta?: { target?: unknown } }).meta?.target;
        const fields = (Array.isArray(target) ? target.map(String) : typeof target === "string" ? [target] : []).filter((f) => f !== "companyId");
        return Response.json({ error: fields.length ? `That ${fields.join(" / ")} already exists` : "That value already exists" }, { status: 409 });
      }
      if (prismaCode === "P2034") return Response.json({ error: "This record changed while you were editing; reload and try again" }, { status: 409 });
      if (prismaCode === "P2025") return Response.json({ error: "Record not found" }, { status: 404 });
      logError("api", err, { path: req.url });
      return Response.json({ error: "Something went wrong" }, { status: 500 });
    }
  };
}

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

export { issueMessage } from "@/lib/validation";
