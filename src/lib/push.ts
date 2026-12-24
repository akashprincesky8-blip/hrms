import webpush from "web-push";
import { db } from "@/lib/db";
import { logError } from "@/lib/logger";

/**
 * Web Push (VAPID). Configured only when all three env vars are set; without
 * them the app works as before and the UI says push is unavailable.
 *
 * Notifications are delivered through an outbox: every row in Notification
 * starts with pushedAt = null and the dispatcher claims, sends and stamps
 * them after the request that created them has committed. Push payloads are
 * generic ("You have a task update") — names, dates, amounts and bodies never
 * leave the server, because lock screens show them to anyone nearby.
 */
export function pushConfig() {
  const publicKey = process.env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim();
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

/**
 * The server POSTs to whatever endpoint a browser registers, so only real
 * push services are accepted — otherwise a subscription could aim the
 * server at internal addresses (SSRF).
 */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)notify\.windows\.com$/, /^web\.push\.apple\.com$/, /(^|\.)push\.apple\.com$/];
export function allowedPushEndpoint(endpoint: string) {
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && !url.port && PUSH_HOSTS.some((host) => host.test(url.hostname));
  } catch {
    return false;
  }
}

let configured = false;
function ensureConfigured() {
  const config = pushConfig();
  if (!config) return false;
  if (!configured) {
    webpush.setVapidDetails(config.subject, config.publicKey, config.privateKey);
    configured = true;
  }
  return true;
}

const GENERIC: Record<string, string> = {
  TASK: "You have a task update",
  ATTENDANCE: "You have an attendance update",
  LEAVE: "You have a leave update",
  APPROVAL: "An approval is waiting for you",
  PAYROLL: "You have a payroll update",
};

/** The only text that leaves the server: generic per type, plus an in-app link. */
export function pushPayload(n: { type: string; link: string | null }, unread: number) {
  const link = n.link && n.link.startsWith("/") && !n.link.startsWith("//") ? n.link : "/dashboard";
  return JSON.stringify({ title: "Nypun HRMS", body: GENERIC[n.type] ?? "You have a new notification", link, badge: unread });
}

const MAX_AGE_MS = 60 * 60 * 1000; // older pending rows are stamped, not pushed
let running: Promise<void> | null = null;

/** Claim pending notifications and push them. Safe to call concurrently. */
export function dispatchPendingPush(): Promise<void> {
  if (running) return running;
  running = (async () => {
    try {
      // Claim atomically so two server instances never push the same row:
      // lock a batch (skipping rows another instance holds) and stamp it in one transaction.
      const claimed = await db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<{ id: string; userId: string; type: string; link: string | null; createdAt: Date }[]>`
          SELECT id, userId, type, link, createdAt FROM Notification
          WHERE pushedAt IS NULL ORDER BY createdAt LIMIT 200 FOR UPDATE SKIP LOCKED`;
        if (rows.length) await tx.notification.updateMany({ where: { id: { in: rows.map((n) => n.id) }, pushedAt: null }, data: { pushedAt: new Date() } });
        return rows;
      });
      if (!claimed.length || !ensureConfigured()) return;
      const fresh = claimed.filter((n) => Date.now() - new Date(n.createdAt).getTime() < MAX_AGE_MS);
      const userIds = [...new Set(fresh.map((n) => n.userId))];
      if (!userIds.length) return;
      const [subscriptions, unread] = await Promise.all([
        db.pushSubscription.findMany({ where: { userId: { in: userIds }, user: { isActive: true } } }),
        db.notification.groupBy({ by: ["userId"], where: { userId: { in: userIds }, isRead: false }, _count: { _all: true } }),
      ]);
      const unreadBy = new Map(unread.map((u) => [u.userId, u._count._all]));
      // One push per user per batch: several rows at once become the newest one.
      const latest = new Map<string, (typeof fresh)[number]>();
      for (const n of fresh) latest.set(n.userId, n);
      await Promise.all(subscriptions.map(async (sub) => {
        const n = latest.get(sub.userId);
        if (!n) return;
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } }, pushPayload(n, unreadBy.get(sub.userId) ?? 1), { TTL: 3600, urgency: "normal" });
          await db.pushSubscription.update({ where: { id: sub.id }, data: { lastUsedAt: new Date() } });
        } catch (error) {
          const status = (error as { statusCode?: number }).statusCode;
          // Expired or unsubscribed in the browser: forget it.
          if (status === 404 || status === 410) await db.pushSubscription.deleteMany({ where: { id: sub.id } });
          else logError("push-send", error, { status });
        }
      }));
    } catch (error) {
      logError("push-dispatch", error);
    } finally {
      running = null;
    }
  })();
  return running;
}
