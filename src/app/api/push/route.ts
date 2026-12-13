import { z } from "zod";
import { db } from "@/lib/db";
import { handle, requireAuth, jsonError, issueMessage } from "@/lib/api";
import { allowedPushEndpoint, pushConfig } from "@/lib/push";

const subscribeSchema = z.object({
  endpoint: z.string().url().max(1000).refine(allowedPushEndpoint, "Unsupported push service"),
  keys: z.object({ p256dh: z.string().min(20).max(200), auth: z.string().min(8).max(100) }),
});

/** Whether push is configured, the public VAPID key, and this user's device count. */
export const GET = handle(async () => {
  const session = await requireAuth();
  const config = pushConfig();
  const devices = await db.pushSubscription.count({ where: { userId: session.sub } });
  return Response.json({ enabled: !!config, publicKey: config?.publicKey ?? null, devices });
});

export const POST = handle(async (req: Request) => {
  const session = await requireAuth();
  if (!pushConfig()) return jsonError("Push notifications are not configured on this server", 503);
  const parsed = subscribeSchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return jsonError(issueMessage(parsed.error, "Invalid subscription"));
  const { endpoint, keys } = parsed.data;
  const userAgent = req.headers.get("user-agent")?.slice(0, 200) ?? null;
  // A browser re-subscribing (renewal) or a shared device changing hands
  // moves the endpoint to the signed-in user.
  await db.pushSubscription.upsert({
    where: { endpoint },
    create: { userId: session.sub, endpoint, p256dh: keys.p256dh, auth: keys.auth, userAgent },
    update: { userId: session.sub, p256dh: keys.p256dh, auth: keys.auth, userAgent },
  });
  return Response.json({ ok: true });
});

export const DELETE = handle(async (req: Request) => {
  const session = await requireAuth();
  const body = (await req.json().catch(() => null)) as { endpoint?: unknown } | null;
  const endpoint = typeof body?.endpoint === "string" ? body.endpoint : null;
  // Without an endpoint: sign this user out of push on every device.
  await db.pushSubscription.deleteMany({ where: { userId: session.sub, ...(endpoint ? { endpoint } : {}) } });
  return Response.json({ ok: true });
});
