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
/** A key still "in progress" after this long belongs to a crashed request. */
export const IDEMPOTENCY_ABANDONED_MS = 5 * 60 * 1000;
/** Response fields that carry credentials; such responses are never stored for replay. */
const CREDENTIAL_FIELDS = new Set(["temporaryPassword", "token"]);

function carriesCredential(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== "object" || depth > 6) return false;
  if (Array.isArray(value)) return value.some((item) => carriesCredential(item, depth + 1));
  return Object.entries(value).some(([field, inner]) => CREDENTIAL_FIELDS.has(field) || carriesCredential(inner, depth + 1));
}

/** True when a JSON response body must not be kept for replay. */
export function isCredentialResponse(body: string): boolean {
  try {
    return carriesCredential(JSON.parse(body));
  } catch {
    return false;
  }
}

/** The signed-in user a request's cookies name (signature check only). */
async function requestUserId(): Promise<string | null> {
  try {
    return (await getPunchSession())?.sub ?? null;
  } catch {
    return null;
  }
}

const inProgress = () => Response.json(
  { error: "This request is still being processed; try again shortly", retryable: true },
  { status: 409, headers: { "Retry-After": "5" } },
);

/**
 * Run a write once per Idempotency-Key. The offline queue retries a request
 * whose response was lost; the repeat gets the stored first response instead
 * of creating a second leave request or claim.
 *
 * - A key belongs to the user who first sent it: another user (or a signed-out
 *   caller) can never read or reuse it, and a replay re-checks that the
 *   session is still live (not signed out, deactivated or password-reset).
 * - Server errors (5xx) and responses that carry credentials
 *   (temporaryPassword / token) are not stored.
 * - A key left "in progress" for 5 minutes (the server crashed mid-request)
 *   is abandoned and the request runs again; a younger one answers 409 with
 *   Retry-After so the queue tries later.
 */
async function once(req: Request, key: string, userId: string, run: () => Promise<Response>, reclaimed = false): Promise<Response> {
  const path = new URL(req.url).pathname;
  // Keys only need to outlive the offline queue's retry window.
  if (Math.random() < 0.02) await db.idempotencyKey.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - 7 * 86400000) } } });
  try {
    await db.idempotencyKey.create({ data: { key, path, userId } });
  } catch (error) {
    if ((error as { code?: string }).code !== "P2002") throw error;
    const seen = await db.idempotencyKey.findUnique({ where: { key } });
    if (!seen || seen.path !== path || seen.userId !== userId) return Response.json({ error: "This request key was already used" }, { status: 409 });
    if (seen.status == null) {
      if (!reclaimed && Date.now() - seen.createdAt.getTime() > IDEMPOTENCY_ABANDONED_MS) {
        // Only the caller that removes this exact row re-runs the request.
        const { count } = await db.idempotencyKey.deleteMany({ where: { key, status: null, createdAt: seen.createdAt } });
        if (count === 1) return once(req, key, userId, run, true);
      }
      return inProgress();
    }
    const live = await freshPunchSession().catch(() => null);
    if (!live || live.sub !== userId) return Response.json({ error: "Please sign in to continue" }, { status: 401 });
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
  if (isCredentialResponse(body)) {
    await db.idempotencyKey.deleteMany({ where: { key } });
    return response;
  }
  await db.idempotencyKey.update({ where: { key }, data: { status: response.status, body } });
  return response;
}

type DbErrorShape = { code?: unknown; message?: unknown; meta?: { code?: unknown; message?: unknown; target?: unknown }; cause?: { code?: unknown; originalCode?: unknown } };

/** Fixed RAISE EXCEPTION texts from the database triggers, with the message shown for each. */
const TRIGGER_MESSAGES: [pattern: RegExp, message: string][] = [
  [/Raw punch logs are append-only|Raw punch logs cannot be deleted/, "Raw punch logs cannot be changed or deleted; record a correction instead"],
  [/Reviewed policies are immutable/, "This compensation schedule was already reviewed and cannot be changed"],
  [/Reject policy instead of deleting/, "Reject the compensation schedule instead of deleting it"],
  [/Invalid contractor assignment/, "That worker cannot be assigned to this contractor"],
  [/Published statutory rules cannot be deleted/, "Published statutory rules cannot be deleted"],
  [/Published statutory rules are immutable/, "Published statutory rules cannot be changed; publish a new version"],
  [/A retired statutory rule cannot be reopened/, "A retired statutory rule cannot be reopened"],
];

/**
 * Turn known database failures into safe, actionable answers. Unknown errors
 * return null and become a generic 500 (logged, never echoed).
 */
export function databaseErrorResponse(err: unknown): Response | null {
  if (typeof err !== "object" || err === null) return null;
  const e = err as DbErrorShape;
  const message = [e.message, e.meta?.message].filter((m) => typeof m === "string").join("\n");
  if (message.includes("HRMS_PAYROLL_PERIOD_LOCKED")) return Response.json({ error: "This payroll period is processing or completed" }, { status: 409 });
  // Raised by the attendance lock trigger (prisma/migrations/*_attendance_lock_guard).
  const lockedMonth = /Attendance for (\d{4}-\d{2}) is locked/.exec(message)?.[1];
  if (lockedMonth) return Response.json({ error: `Attendance for ${lockedMonth} is locked. Ask HR to request an unlock first.` }, { status: 409 });
  const trigger = TRIGGER_MESSAGES.find(([pattern]) => pattern.test(message));
  if (trigger) return Response.json({ error: trigger[1] }, { status: 409 });

  const code = e.code === undefined ? undefined : String(e.code);
  const sqlState = [e.meta?.code, e.cause?.originalCode, e.cause?.code, code].map((v) => (v === undefined ? "" : String(v))).find((v) => /^[0-9A-Z]{5}$/.test(v) && !v.startsWith("P"));
  if (code === "P2002" || sqlState === "23505") {
    // Name the clashing field(s), e.g. "code" or "title", minus the tenant key.
    const target = e.meta?.target;
    const fields = (Array.isArray(target) ? target.map(String) : typeof target === "string" ? [target] : []).filter((f) => f !== "companyId");
    return Response.json({ error: fields.length ? `That ${fields.join(" / ")} already exists` : "That value already exists" }, { status: 409 });
  }
  if (code === "P2003" || sqlState === "23503" || /violates foreign key constraint/.test(message)) {
    return Response.json({ error: "This record is still in use" }, { status: 409 });
  }
  if (code === "P2004" || sqlState === "23514" || /violates check constraint/.test(message)) {
    return Response.json({ error: "Some values are not allowed for this record; check them and try again" }, { status: 400 });
  }
  if (code === "P2034" || sqlState === "40001" || sqlState === "40P01") {
    return Response.json({ error: "This record changed while you were editing; reload and try again", retryable: true }, { status: 409, headers: { "Retry-After": "1" } });
  }
  if (code === "P2028") {
    return Response.json({ error: "The server is busy; try again in a moment", retryable: true }, { status: 503, headers: { "Retry-After": "2" } });
  }
  if (code === "P2025") return Response.json({ error: "Record not found" }, { status: 404 });
  return null;
}

export function handle<Ctx = unknown>(fn: Handler<Ctx>) {
  return async (req: Request, ctx: Ctx): Promise<Response> => {
    try {
      if (!originAllowed(req)) return Response.json({ error: "Cross-origin request rejected" }, { status: 403 });
      if (req.method === "GET" || req.method === "HEAD") return await fn(req, ctx);
      const key = req.headers.get("idempotency-key");
      // Keys are bound to a signed-in user; anonymous requests (sign-in,
      // terminal PIN) run normally and are never stored for replay.
      const userId = key && IDEMPOTENCY_KEY.test(key) ? await requestUserId() : null;
      const response = key && userId ? await once(req, key, userId, () => fn(req, ctx)) : await fn(req, ctx);
      // Writes may have queued notifications: push them now that they committed.
      if (response.status < 400) void dispatchPendingPush();
      return response;
    } catch (err) {
      if (err instanceof ApiError) return Response.json({ error: err.message }, { status: err.status });
      const mapped = databaseErrorResponse(err);
      if (mapped) return mapped;
      logError("api", err, { path: req.url });
      return Response.json({ error: "Something went wrong" }, { status: 500 });
    }
  };
}

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}

export { issueMessage } from "@/lib/validation";
