import { getSession } from "./auth";
import type { Role } from "@prisma/client";

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Throw 401/403 unless the caller holds a valid session (and role). */
export async function requireAuth(roles?: Role[]) {
  const session = await getSession();
  if (!session) throw new ApiError(401, "Please sign in to continue");
  if (roles && roles.length > 0 && !roles.includes(session.role)) {
    throw new ApiError(403, "You do not have permission for this action");
  }
  return session;
}

type Handler<Ctx> = (req: Request, ctx: Ctx) => Promise<Response>;

/** Wrap a route handler with consistent error → JSON mapping. */
export function handle<Ctx = unknown>(fn: Handler<Ctx>) {
  return async (req: Request, ctx: Ctx): Promise<Response> => {
    try {
      return await fn(req, ctx);
    } catch (err) {
      if (err instanceof ApiError) {
        return Response.json({ error: err.message }, { status: err.status });
      }
      console.error("[api]", err);
      return Response.json({ error: "Something went wrong" }, { status: 500 });
    }
  };
}

export function jsonError(message: string, status = 400) {
  return Response.json({ error: message }, { status });
}
