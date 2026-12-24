import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * A minimal in-memory IndexedDB: enough of open / transaction / objectStore
 * (get, getAll, put, delete, clear) for src/lib/offline.ts. Requests resolve
 * and transactions complete on a later tick, like the real API.
 */
function fakeIndexedDB() {
  const stores = new Map<string, Map<string, unknown>>();
  const keyPaths = new Map<string, string>();
  const later = (fn: () => void) => setTimeout(fn, 0);
  const database = {
    objectStoreNames: { contains: (n: string) => stores.has(n) },
    createObjectStore(name: string, opts: { keyPath: string }) {
      stores.set(name, new Map());
      keyPaths.set(name, opts.keyPath);
    },
    transaction(name: string) {
      const t: { oncomplete?: () => void; onerror?: () => void; onabort?: () => void; error: null; objectStore: (n: string) => unknown } = {
        error: null,
        objectStore: (n: string) => {
          const s = stores.get(n)!;
          const key = keyPaths.get(n)!;
          const req = (result: unknown) => ({ result });
          return {
            get: (id: string) => req(structuredClone(s.get(id))),
            getAll: () => req([...s.values()].map((v) => structuredClone(v))),
            put: (v: Record<string, unknown>) => { s.set(String(v[key]), structuredClone(v)); return req(undefined); },
            delete: (id: string) => { s.delete(id); return req(undefined); },
            clear: () => { s.clear(); return req(undefined); },
          };
        },
      };
      void name;
      later(() => t.oncomplete?.());
      return t;
    },
  };
  return {
    stores,
    factory: {
      open() {
        const req: { result: typeof database; onupgradeneeded?: () => void; onsuccess?: () => void; onerror?: () => void; error: null } = { result: database, error: null };
        later(() => { if (!stores.size) req.onupgradeneeded?.(); req.onsuccess?.(); });
        return req;
      },
    },
  };
}

const idb = fakeIndexedDB();
const events: string[] = [];
const nav: { onLine: boolean; serviceWorker?: unknown; locks?: unknown } = { onLine: true };
const fetchMock = vi.fn();

beforeAll(() => {
  vi.stubGlobal("indexedDB", idb.factory);
  vi.stubGlobal("window", { dispatchEvent: (e: Event) => { events.push(e.type); return true; } });
  vi.stubGlobal("navigator", nav);
  vi.stubGlobal("fetch", fetchMock);
});

type Offline = typeof import("../src/lib/offline");
let off: Offline;

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

beforeEach(async () => {
  off ??= await import("../src/lib/offline");
  await off.clearOfflineData();
  fetchMock.mockReset();
  events.length = 0;
  nav.onLine = true;
  delete nav.locks;
  delete nav.serviceWorker;
});
afterEach(() => vi.useRealTimers());

describe("offline drafts", () => {
  it("saves, loads and clears a draft", async () => {
    await off.saveDraft("leave-apply", { from: "2026-12-24", reason: "Family" });
    expect(await off.loadDraft("leave-apply")).toEqual({ from: "2026-12-24", reason: "Family" });
    await off.clearDraft("leave-apply");
    expect(await off.loadDraft("leave-apply")).toBeNull();
  });

  it("treats drafts older than two weeks as stale", async () => {
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now - 15 * 86400000);
    await off.saveDraft("old", { a: "1" });
    spy.mockReturnValue(now);
    expect(await off.loadDraft("old")).toBeNull();
    spy.mockRestore();
  });
});

describe("offline owner", () => {
  it("wipes another user's drafts and queue when the owner changes", async () => {
    await off.setOfflineOwner("user-a");
    await off.saveDraft("d", { x: "1" });
    await off.setOfflineOwner("user-a");
    expect(await off.loadDraft("d")).toEqual({ x: "1" });
    await off.setOfflineOwner("user-b");
    expect(await off.loadDraft("d")).toBeNull();
    expect(idb.stores.get("meta")!.get("owner")).toEqual({ k: "owner", v: "user-b" });
  });
});

describe("submitOrQueue", () => {
  it("sends immediately when online and returns the server data", async () => {
    fetchMock.mockResolvedValue(json(200, { id: "lr1" }));
    const result = await off.submitOrQueue("/api/leave", { days: 1 }, "Leave request");
    expect(result).toEqual({ queued: false, data: { id: "lr1" } });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/leave");
    expect(init.headers["Idempotency-Key"]).toBeTruthy();
    expect(await off.listQueue()).toEqual([]);
  });

  it("throws the server's refusal instead of queueing it", async () => {
    fetchMock.mockResolvedValue(json(409, { error: "Not enough leave balance" }));
    await expect(off.submitOrQueue("/api/leave", {}, "Leave")).rejects.toThrow("Not enough leave balance");
    fetchMock.mockResolvedValue(new Response("oops", { status: 400 }));
    await expect(off.submitOrQueue("/api/leave", {}, "Leave")).rejects.toThrow("Request failed (400)");
    expect(await off.listQueue()).toEqual([]);
  });

  it("queues without calling the server while the browser is offline", async () => {
    nav.onLine = false;
    const sync = { register: vi.fn().mockResolvedValue(undefined) };
    nav.serviceWorker = { ready: Promise.resolve({ sync }) };
    expect(await off.submitOrQueue("/api/finance", { amount: 500 }, "Expense claim")).toEqual({ queued: true });
    expect(fetchMock).not.toHaveBeenCalled();
    const [item] = await off.listQueue();
    expect(item).toMatchObject({ url: "/api/finance", body: { amount: 500 }, label: "Expense claim", state: "pending", attempts: 0 });
    expect(events).toContain(off.QUEUE_EVENT);
    await new Promise((r) => setTimeout(r, 0));
    expect(sync.register).toHaveBeenCalledWith("nypun-queue");
  });

  it("queues on a network failure and on the service worker's offline 503", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await off.submitOrQueue("/api/leave", { n: 1 }, "First")).toEqual({ queued: true });
    fetchMock.mockResolvedValueOnce(json(503, { error: "offline" }, { "x-offline": "1" }));
    expect(await off.submitOrQueue("/api/leave", { n: 2 }, "Second")).toEqual({ queued: true });
    expect((await off.listQueue()).map((q) => q.label)).toEqual(["First", "Second"]);
  });
});

describe("flushQueue", () => {
  async function queue(label: string) {
    nav.onLine = false;
    await off.submitOrQueue("/api/leave", { label }, label);
    nav.onLine = true;
  }

  it("does nothing while offline", async () => {
    await queue("a");
    nav.onLine = false;
    expect(await off.flushQueue()).toEqual({ sent: 0, failed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("replays in order with the original idempotency key and removes sent items", async () => {
    await queue("a");
    await queue("b");
    const ids = (await off.listQueue()).map((q) => q.id);
    fetchMock.mockResolvedValue(json(201, { ok: true }));
    expect(await off.flushQueue()).toEqual({ sent: 2, failed: 0 });
    expect(fetchMock.mock.calls.map(([, init]) => init.headers["Idempotency-Key"])).toEqual(ids);
    expect(await off.listQueue()).toEqual([]);
  });

  it("keeps a refused item visible as failed and carries on", async () => {
    await queue("refused");
    await queue("ok");
    fetchMock.mockResolvedValueOnce(json(422, { error: "Payroll period is locked" })).mockResolvedValueOnce(json(200, {}));
    expect(await off.flushQueue()).toEqual({ sent: 1, failed: 1 });
    const [item] = await off.listQueue();
    expect(item).toMatchObject({ label: "refused", state: "failed", attempts: 1, lastError: "Payroll period is locked" });

    // A failed item is skipped until retried; a retry sends it again.
    fetchMock.mockResolvedValue(json(200, {}));
    expect(await off.flushQueue()).toEqual({ sent: 0, failed: 0 });
    await off.retryQueued(item.id);
    expect(await off.listQueue()).toEqual([]);
    await off.retryQueued("missing"); // no-op
  });

  it("stops at a network failure or a retryable server error and counts the attempt", async () => {
    await queue("a");
    await queue("b");
    fetchMock.mockRejectedValueOnce(new TypeError("offline"));
    expect(await off.flushQueue()).toEqual({ sent: 0, failed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await off.listQueue())[0]).toMatchObject({ label: "a", attempts: 1, state: "pending" });

    fetchMock.mockResolvedValueOnce(json(503, { error: "Busy" }));
    expect(await off.flushQueue()).toEqual({ sent: 0, failed: 0 });
    expect((await off.listQueue())[0]).toMatchObject({ label: "a", attempts: 2, state: "pending", lastError: "Busy" });
  });

  it("uses a Web Lock when available so only one tab flushes", async () => {
    await queue("a");
    const request = vi.fn(async (_name: string, fn: () => Promise<void>) => fn());
    nav.locks = { request };
    fetchMock.mockResolvedValue(json(200, {}));
    expect(await off.flushQueue()).toEqual({ sent: 1, failed: 0 });
    expect(request).toHaveBeenCalledWith("nypun-queue", expect.any(Function));
  });

  it("lets the user discard a queued item", async () => {
    await queue("a");
    const [item] = await off.listQueue();
    await off.discardQueued(item.id);
    expect(await off.listQueue()).toEqual([]);
  });
});

describe("retryable conflicts (audit D1)", () => {
  async function queue(label: string) {
    nav.onLine = false;
    await off.submitOrQueue("/api/leave", { label }, label);
    nav.onLine = true;
  }

  it("recognises retryable answers", async () => {
    expect(await off.isRetryableResponse(json(409, { error: "changed", retryable: true }))).toBe(true);
    expect(await off.isRetryableResponse(json(409, { error: "busy" }, { "retry-after": "5" }))).toBe(true);
    expect(await off.isRetryableResponse(json(409, { error: "Not enough leave balance" }))).toBe(false);
    expect(await off.isRetryableResponse(new Response("x", { status: 409 }))).toBe(false);
    expect(await off.isRetryableResponse(json(503, {}))).toBe(true);
    expect(await off.isRetryableResponse(json(422, {}))).toBe(false);
  });

  it("backs off exponentially, honours Retry-After and caps the wait", () => {
    const none = () => 0;
    expect(off.backoffMs(1, null, none)).toBe(2000);
    expect(off.backoffMs(2, null, none)).toBe(4000);
    expect(off.backoffMs(4, null, none)).toBe(16000);
    expect(off.backoffMs(30, null, none)).toBe(5 * 60 * 1000);
    expect(off.backoffMs(1, "7", none)).toBe(7000);
    expect(off.backoffMs(1, "0", none)).toBe(2000);
    expect(off.backoffMs(1, "soon", none)).toBe(2000);
    expect(off.backoffMs(1, null, () => 1)).toBe(2400);
  });

  it("queues a send that hit a retryable conflict instead of reporting a refusal", async () => {
    fetchMock.mockResolvedValueOnce(json(409, { error: "This record changed while you were editing; reload and try again", retryable: true }, { "retry-after": "1" }));
    expect(await off.submitOrQueue("/api/leave", { n: 1 }, "Leave")).toEqual({ queued: true });
    const [item] = await off.listQueue();
    expect(item).toMatchObject({ state: "pending", attempts: 1 });
    expect(item.nextAttemptAt).toBeGreaterThan(Date.now());
  });

  it("keeps a retryable 409 pending, waits out the backoff, then resends with the same key", async () => {
    await queue("a");
    await queue("b");
    const [first] = await off.listQueue();
    fetchMock.mockResolvedValueOnce(json(409, { error: "This request is still being processed", retryable: true }, { "retry-after": "5" }));
    expect(await off.flushQueue()).toEqual({ sent: 0, failed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [waiting] = await off.listQueue();
    expect(waiting).toMatchObject({ label: "a", state: "pending", attempts: 1 });
    expect(waiting.nextAttemptAt! - Date.now()).toBeGreaterThan(4000);

    // Inside the backoff window nothing is sent, not even the later item.
    expect(await off.flushQueue()).toEqual({ sent: 0, failed: 0 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 10_000);
    try {
      fetchMock.mockResolvedValue(json(201, { ok: true }));
      expect(await off.flushQueue()).toEqual({ sent: 2, failed: 0 });
      expect(fetchMock.mock.calls[1][1].headers["Idempotency-Key"]).toBe(first.id);
    } finally {
      clock.mockRestore();
    }
  });

  it("still treats a plain 409 as a refusal", async () => {
    await queue("refused");
    fetchMock.mockResolvedValueOnce(json(409, { error: "Not enough leave balance" }));
    expect(await off.flushQueue()).toEqual({ sent: 0, failed: 1 });
    expect((await off.listQueue())[0]).toMatchObject({ state: "failed", lastError: "Not enough leave balance" });
  });
});
