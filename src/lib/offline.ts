"use client";

/**
 * Offline support for the HRMS shell: form drafts and a queue of requests
 * made while offline, both in IndexedDB.
 *
 * Safety rules:
 * - Only requests that are safe to send later are queued: an employee's own
 *   leave application and expense / advance requests. Attendance punches are
 *   never queued — the server stamps the time, and a late replay would record
 *   the wrong time.
 * - A busy server (5xx, 408, 429) or a 409 the server marks retryable (a
 *   write conflict, or the same request still being processed) is not a
 *   refusal: the item stays pending and is resent with exponential backoff.
 * - Nothing is reported as done until the server answers 2xx. A queued item
 *   says "waiting to sync"; a refused one says why and stays until dismissed.
 * - Every replay carries the same Idempotency-Key, so a request whose answer
 *   was lost is not applied twice (the server stores the first response).
 * - Data belongs to one signed-in user: switching user or signing out wipes it.
 *   No tokens, passwords or secrets are ever stored here.
 */

export type QueueItem = {
  id: string;
  url: string;
  method: "POST";
  body: unknown;
  label: string;
  createdAt: number;
  attempts: number;
  state: "pending" | "failed";
  lastError?: string;
  /** Earliest time (ms) to resend after a busy/conflict answer (backoff). */
  nextAttemptAt?: number;
};

type Draft = { id: string; values: Record<string, string>; savedAt: number };

const DB_NAME = "nypun-offline";
const QUEUE = "queue";
const DRAFTS = "drafts";
const META = "meta";
export const QUEUE_EVENT = "nypun:queue";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
  if (typeof indexedDB === "undefined") return Promise.reject(new Error("IndexedDB unavailable"));
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(QUEUE)) db.createObjectStore(QUEUE, { keyPath: "id" });
        if (!db.objectStoreNames.contains(DRAFTS)) db.createObjectStore(DRAFTS, { keyPath: "id" });
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META, { keyPath: "k" });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });
  }
  return dbPromise;
}

async function tx<T>(store: string, mode: IDBTransactionMode, run: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = run(t.objectStore(store));
    t.oncomplete = () => resolve(req ? (req.result as T) : undefined);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error);
  });
}

function emit() {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(QUEUE_EVENT));
}

/** Bind the store to the signed-in user; another user's leftovers are wiped. */
export async function setOfflineOwner(owner: string) {
  try {
    const current = await tx<{ k: string; v: string }>(META, "readonly", (s) => s.get("owner"));
    if (current?.v !== owner) {
      await clearOfflineData();
      await tx(META, "readwrite", (s) => { s.put({ k: "owner", v: owner }); });
    }
  } catch {
    /* private mode / no IndexedDB: offline extras are simply unavailable */
  }
}

/** Wipe drafts, queue and owner (sign-out). */
export async function clearOfflineData() {
  cancelScheduledFlush();
  try {
    await Promise.all([QUEUE, DRAFTS, META].map((store) => tx(store, "readwrite", (s) => { s.clear(); })));
  } catch {
    /* nothing stored */
  }
  emit();
}

// ---------- drafts ----------

export async function saveDraft(id: string, values: Record<string, string>) {
  try {
    await tx(DRAFTS, "readwrite", (s) => { s.put({ id, values, savedAt: Date.now() } satisfies Draft); });
  } catch {
    /* drafts are best effort */
  }
}

export async function loadDraft(id: string): Promise<Record<string, string> | null> {
  try {
    const draft = await tx<Draft>(DRAFTS, "readonly", (s) => s.get(id));
    // Drafts older than two weeks are stale (dates, balances moved on).
    return draft && Date.now() - draft.savedAt < 14 * 86400000 ? draft.values : null;
  } catch {
    return null;
  }
}

export async function clearDraft(id: string) {
  try {
    await tx(DRAFTS, "readwrite", (s) => { s.delete(id); });
  } catch {
    /* ignore */
  }
}

// ---------- queue ----------

export async function listQueue(): Promise<QueueItem[]> {
  try {
    const all = (await tx<QueueItem[]>(QUEUE, "readonly", (s) => s.getAll())) ?? [];
    return all.sort((a, b) => a.createdAt - b.createdAt);
  } catch {
    return [];
  }
}

export async function discardQueued(id: string) {
  await tx(QUEUE, "readwrite", (s) => { s.delete(id); });
  emit();
}

async function putQueued(item: QueueItem) {
  await tx(QUEUE, "readwrite", (s) => { s.put(item); });
  emit();
}

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}${Math.random().toString(36).slice(2)}`;
}

async function send(item: Pick<QueueItem, "id" | "url" | "method" | "body">) {
  return fetch(item.url, {
    method: item.method,
    headers: { "Content-Type": "application/json", "Idempotency-Key": item.id },
    body: JSON.stringify(item.body),
    credentials: "same-origin",
  });
}

async function errorText(res: Response) {
  try {
    const data = await res.json();
    return typeof data?.error === "string" ? data.error : `Request failed (${res.status})`;
  } catch {
    return `Request failed (${res.status})`;
  }
}

/**
 * True when an HTTP answer means "try again later" rather than "refused":
 * server trouble, timeouts, rate limits, and a 409 the server flags as
 * retryable (body `retryable: true` or a Retry-After header).
 */
export async function isRetryableResponse(res: Response): Promise<boolean> {
  if (res.status >= 500 || res.status === 408 || res.status === 429) return true;
  if (res.status !== 409) return false;
  if (res.headers.get("retry-after")) return true;
  try {
    const data = await res.clone().json();
    return data?.retryable === true;
  } catch {
    return false;
  }
}

const MIN_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 5 * 60 * 1000;

/**
 * Wait before resending: the server's Retry-After when given, otherwise
 * 2s, 4s, 8s ... capped at 5 minutes, with up to 20% jitter so many devices
 * coming back online do not resend in lockstep.
 */
export function backoffMs(attempts: number, retryAfter: string | null, random = Math.random): number {
  const seconds = retryAfter != null && /^\d+$/.test(retryAfter.trim()) ? Number(retryAfter.trim()) : NaN;
  const base = Number.isFinite(seconds)
    ? seconds * 1000
    : MIN_BACKOFF_MS * 2 ** Math.max(0, Math.min(attempts - 1, 20));
  const capped = Math.min(MAX_BACKOFF_MS, Math.max(MIN_BACKOFF_MS, base));
  return Math.round(capped * (1 + 0.2 * random()));
}

let flushTimer: ReturnType<typeof setTimeout> | null = null;

function cancelScheduledFlush() {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = null;
}

/** Resend the queue once the earliest backoff ends (one timer at a time). */
function scheduleFlush(at: number) {
  cancelScheduledFlush();
  flushTimer = setTimeout(() => {
    flushTimer = null;
    void flushQueue();
  }, Math.max(0, at - Date.now()));
}

async function requestBackgroundSync() {
  try {
    const reg = await navigator.serviceWorker?.ready;
    const sync = (reg as ServiceWorkerRegistration & { sync?: { register(tag: string): Promise<void> } })?.sync;
    await sync?.register("nypun-queue");
  } catch {
    /* unsupported: the 'online' listener flushes instead */
  }
}

export type SubmitResult<T> = { queued: false; data: T } | { queued: true };

/**
 * Send now when online; when the network is unreachable, queue the request
 * (same idempotency key) to be sent automatically later. Server refusals
 * (4xx) are thrown as errors — they are never queued.
 */
export async function submitOrQueue<T = unknown>(url: string, body: unknown, label: string): Promise<SubmitResult<T>> {
  const item: QueueItem = { id: newKey(), url, method: "POST", body, label, createdAt: Date.now(), attempts: 0, state: "pending" };
  if (typeof navigator !== "undefined" && navigator.onLine === false) {
    await putQueued(item);
    void requestBackgroundSync();
    return { queued: true };
  }
  let res: Response;
  try {
    res = await send(item);
  } catch {
    await putQueued(item); // network failure: the request may not have arrived
    void requestBackgroundSync();
    return { queued: true };
  }
  if (res.status === 503 && res.headers.get("x-offline") === "1") {
    await putQueued(item); // the service worker answered for an unreachable server
    void requestBackgroundSync();
    return { queued: true };
  }
  if (res.status === 409 && (await isRetryableResponse(res))) {
    // A momentary write conflict: not a refusal. Keep it and resend later.
    const nextAttemptAt = Date.now() + backoffMs(1, res.headers.get("retry-after"));
    await putQueued({ ...item, attempts: 1, lastError: await errorText(res), nextAttemptAt });
    scheduleFlush(nextAttemptAt);
    return { queued: true };
  }
  if (!res.ok) throw new Error(await errorText(res));
  return { queued: false, data: (await res.json()) as T };
}

let flushing = false;

/** Replay pending items in order; stops at the first network failure. */
export async function flushQueue(): Promise<{ sent: number; failed: number }> {
  if (flushing || (typeof navigator !== "undefined" && navigator.onLine === false)) return { sent: 0, failed: 0 };
  flushing = true;
  let sent = 0, failed = 0;
  const run = async () => {
    for (const item of await listQueue()) {
      if (item.state !== "pending") continue;
      // Still backing off: stop here so later items do not overtake it.
      if (item.nextAttemptAt && item.nextAttemptAt > Date.now()) {
        scheduleFlush(item.nextAttemptAt);
        break;
      }
      let res: Response;
      try {
        res = await send(item);
      } catch {
        await putQueued({ ...item, attempts: item.attempts + 1 });
        break; // still offline
      }
      if (res.ok) {
        await discardQueued(item.id);
        sent++;
      } else if (await isRetryableResponse(res)) {
        const attempts = item.attempts + 1;
        const nextAttemptAt = Date.now() + backoffMs(attempts, res.headers.get("retry-after"));
        await putQueued({ ...item, attempts, lastError: await errorText(res), nextAttemptAt });
        scheduleFlush(nextAttemptAt);
        break; // try again later, in order
      } else {
        // Refused (e.g. leave balance changed, period locked): keep it visible.
        await putQueued({ ...item, state: "failed", attempts: item.attempts + 1, lastError: await errorText(res) });
        failed++;
      }
    }
  };
  try {
    const locks = (navigator as Navigator & { locks?: { request(name: string, fn: () => Promise<void>): Promise<void> } }).locks;
    if (locks) await locks.request("nypun-queue", run); // one tab at a time
    else await run();
  } finally {
    flushing = false;
  }
  return { sent, failed };
}

/** Retry a refused item after the user fixed the cause elsewhere. */
export async function retryQueued(id: string) {
  const item = (await listQueue()).find((q) => q.id === id);
  if (!item) return;
  await putQueued({ ...item, state: "pending", lastError: undefined, nextAttemptAt: undefined });
  await flushQueue();
}
