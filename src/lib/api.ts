import { getFreshSession } from "./auth";
import { logError } from "./logger";
import type { Role } from "@prisma/client";

export { ApiError } from "./errors";
import { ApiError } from "./errors";

/** Authenticate against the database so deactivation and role changes take effect immediately. */
export async function requireAuth(roles?: Role[], options?: { allowPasswordChange?: boolean }) {
  const session = await getFreshSession();
  if (!session) throw new ApiError(401, "Please sign in to continue");
  if (session.mustChangePassword && !options?.allowPasswordChange) {
    throw new ApiError(403, "Change your temporary password before continuing");
  }
  if (roles?.length && !roles.includes(session.role)) {
    throw new ApiError(403, "You do not have permission for this action");
  }
  return session;
}

type Handler<Ctx> = (req: Request, ctx: Ctx) => Promise<Response>;

export function handle<Ctx = unknown>(fn: Handler<Ctx>) {
  return async (req: Request, ctx: Ctx): Promise<Response> => {
    try {
      return await fn(req, ctx);
    } catch (err) {
      if (err instanceof ApiError) return Response.json({ error: err.message }, { status: err.status });
      const prismaCode = typeof err === "object" && err !== null && "code" in err ? String((err as { code: unknown }).code) : undefined;
      if (prismaCode === "P2002") return Response.json({ error: "That value already exists" }, { status: 409 });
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
