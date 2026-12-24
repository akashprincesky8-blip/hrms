import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const webpush = vi.hoisted(() => ({ setVapidDetails: vi.fn(), sendNotification: vi.fn() }));
const db = vi.hoisted(() => {
  const mock = {
    $queryRaw: vi.fn(),
    // The claim (SELECT ... FOR UPDATE SKIP LOCKED + stamp) runs in one transaction on this same mock.
    $transaction: vi.fn(),
    pushSubscription: { findMany: vi.fn(), update: vi.fn(), deleteMany: vi.fn() },
    notification: { groupBy: vi.fn(), updateMany: vi.fn() },
  };
  mock.$transaction.mockImplementation(async (fn: (tx: typeof mock) => unknown) => fn(mock));
  return mock;
});
const logError = vi.hoisted(() => vi.fn());
vi.mock("web-push", () => ({ default: webpush }));
vi.mock("@/lib/db", () => ({ db }));
vi.mock("@/lib/logger", () => ({ logError }));

import { allowedPushEndpoint, dispatchPendingPush, pushConfig, pushPayload } from "../src/lib/push";

const sub = (id: string, userId: string) => ({ id, userId, endpoint: `https://fcm.googleapis.com/${id}`, p256dh: "p", auth: "a" });
const row = (id: string, userId: string, type = "TASK", ageMs = 0) => ({ id, userId, type, link: "/tasks", createdAt: new Date(Date.now() - ageMs) });

function setVapid() {
  vi.stubEnv("VAPID_PUBLIC_KEY", " pub ");
  vi.stubEnv("VAPID_PRIVATE_KEY", "priv");
  vi.stubEnv("VAPID_SUBJECT", "mailto:ops@example.com");
}

beforeEach(() => {
  vi.clearAllMocks();
  db.pushSubscription.findMany.mockResolvedValue([]);
  db.notification.groupBy.mockResolvedValue([]);
  db.pushSubscription.update.mockResolvedValue({});
  db.pushSubscription.deleteMany.mockResolvedValue({ count: 1 });
  webpush.sendNotification.mockResolvedValue({});
});
afterEach(() => vi.unstubAllEnvs());

describe("push configuration", () => {
  it("is off unless all three VAPID values are set", () => {
    vi.stubEnv("VAPID_PUBLIC_KEY", "pub");
    vi.stubEnv("VAPID_PRIVATE_KEY", "");
    vi.stubEnv("VAPID_SUBJECT", "mailto:x@example.com");
    expect(pushConfig()).toBeNull();
    setVapid();
    expect(pushConfig()).toEqual({ publicKey: "pub", privateKey: "priv", subject: "mailto:ops@example.com" });
  });
});

describe("push endpoint allow-list (SSRF guard)", () => {
  it("accepts real push services only", () => {
    expect(allowedPushEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(allowedPushEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(allowedPushEndpoint("https://wns2-bl2p.notify.windows.com/w/?token=x")).toBe(true);
    expect(allowedPushEndpoint("https://web.push.apple.com/abc")).toBe(true);
  });
  it("rejects internal, insecure, ported, look-alike and malformed endpoints", () => {
    for (const bad of [
      "http://fcm.googleapis.com/x",
      "https://fcm.googleapis.com:8443/x",
      "https://169.254.169.254/latest",
      "https://localhost/x",
      "https://fcm.googleapis.com.evil.test/x",
      "https://evilpush.apple.com.attacker.test/x",
      "not a url",
    ]) expect(allowedPushEndpoint(bad)).toBe(false);
  });
});

describe("push payload", () => {
  it("is generic per type and never carries the notification text", () => {
    const body = JSON.parse(pushPayload({ type: "LEAVE", link: "/leave" }, 3));
    expect(body).toEqual({ title: "Nypun HRMS", body: "You have a leave update", link: "/leave", badge: 3 });
    expect(JSON.parse(pushPayload({ type: "SOMETHING", link: null }, 1)).body).toBe("You have a new notification");
  });
  it("only links inside the app", () => {
    expect(JSON.parse(pushPayload({ type: "TASK", link: "//evil.test/x" }, 1)).link).toBe("/dashboard");
    expect(JSON.parse(pushPayload({ type: "TASK", link: "https://evil.test" }, 1)).link).toBe("/dashboard");
    expect(JSON.parse(pushPayload({ type: "TASK", link: null }, 1)).link).toBe("/dashboard");
  });
});

describe("dispatchPendingPush", () => {
  it("does nothing beyond claiming when no rows are pending", async () => {
    setVapid();
    db.$queryRaw.mockResolvedValue([]);
    await dispatchPendingPush();
    expect(db.pushSubscription.findMany).not.toHaveBeenCalled();
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it("stamps rows but sends nothing when push is not configured", async () => {
    vi.stubEnv("VAPID_PUBLIC_KEY", "");
    db.$queryRaw.mockResolvedValue([row("n1", "u1")]);
    await dispatchPendingPush();
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);
    expect(db.notification.updateMany).toHaveBeenCalledWith({ where: { id: { in: ["n1"] }, pushedAt: null }, data: { pushedAt: expect.any(Date) } });
    expect(webpush.sendNotification).not.toHaveBeenCalled();
  });

  it("skips rows older than an hour", async () => {
    setVapid();
    db.$queryRaw.mockResolvedValue([row("old", "u1", "TASK", 2 * 60 * 60 * 1000)]);
    await dispatchPendingPush();
    expect(db.pushSubscription.findMany).not.toHaveBeenCalled();
    // VAPID details are applied once, on first configured use.
    expect(webpush.setVapidDetails).toHaveBeenCalledWith("mailto:ops@example.com", "pub", "priv");
  });

  it("sends one generic push per user with the unread badge and records use", async () => {
    setVapid();
    db.$queryRaw.mockResolvedValue([row("n1", "u1", "TASK"), row("n2", "u1", "LEAVE"), row("n3", "u2", "PAYROLL")]);
    db.pushSubscription.findMany.mockResolvedValue([sub("s1", "u1"), sub("s2", "u2"), sub("s3", "u9")]);
    db.notification.groupBy.mockResolvedValue([{ userId: "u1", _count: { _all: 5 } }]);
    await dispatchPendingPush();
    expect(db.pushSubscription.findMany).toHaveBeenCalledWith({ where: { userId: { in: ["u1", "u2"] }, user: { isActive: true } } });
    expect(webpush.sendNotification).toHaveBeenCalledTimes(2);
    const [, payloadU1] = webpush.sendNotification.mock.calls.find(([s]) => s.endpoint.endsWith("s1"))!;
    expect(JSON.parse(payloadU1)).toMatchObject({ body: "You have a leave update", badge: 5 });
    const [, payloadU2] = webpush.sendNotification.mock.calls.find(([s]) => s.endpoint.endsWith("s2"))!;
    expect(JSON.parse(payloadU2)).toMatchObject({ body: "You have a payroll update", badge: 1 });
    expect(db.pushSubscription.update).toHaveBeenCalledTimes(2);
  });

  it("forgets expired subscriptions and logs other send failures", async () => {
    setVapid();
    db.$queryRaw.mockResolvedValue([row("n1", "u1"), row("n2", "u2")]);
    db.pushSubscription.findMany.mockResolvedValue([sub("gone", "u1"), sub("flaky", "u2")]);
    webpush.sendNotification.mockImplementation(async (s: { endpoint: string }) => {
      throw Object.assign(new Error("push failed"), { statusCode: s.endpoint.endsWith("gone") ? 410 : 500 });
    });
    await dispatchPendingPush();
    expect(db.pushSubscription.deleteMany).toHaveBeenCalledWith({ where: { id: "gone" } });
    expect(db.pushSubscription.deleteMany).toHaveBeenCalledTimes(1);
    expect(logError).toHaveBeenCalledWith("push-send", expect.any(Error), { status: 500 });
  });

  it("shares one run between concurrent callers and logs a failed claim", async () => {
    setVapid();
    let release!: (rows: unknown[]) => void;
    db.$queryRaw.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    const a = dispatchPendingPush();
    const b = dispatchPendingPush();
    expect(b).toBe(a);
    release([]);
    await a;
    expect(db.$queryRaw).toHaveBeenCalledTimes(1);

    db.$queryRaw.mockRejectedValue(new Error("db down"));
    await dispatchPendingPush();
    expect(logError).toHaveBeenCalledWith("push-dispatch", expect.any(Error));
  });
});
