"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Bell, BellOff, CloudOff, Download, RefreshCw, Share, Wifi, X } from "lucide-react";
import { Modal, toast } from "./ui";
import { clearOfflineData, discardQueued, flushQueue, listQueue, QUEUE_EVENT, retryQueued, setOfflineOwner, type QueueItem } from "@/lib/offline";

/**
 * Registers the service worker (production only) and runs the safe update
 * flow: a new version waits until the user presses "Update now", then the
 * page reloads exactly once.
 */
export function PwaRegister() {
  const [waiting, setWaiting] = useState<ServiceWorker | null>(null);
  const reloaded = useRef(false);
  // Reload only after this tab asked for the update. The first install also
  // fires controllerchange (clients.claim), and other tabs see it when one tab
  // updates: reloading there would throw away whatever the user was typing.
  const requested = useRef(false);
  const router = useRouter();

  useEffect(() => {
    if (!("serviceWorker" in navigator) || process.env.NODE_ENV !== "production") return;
    let registration: ServiceWorkerRegistration | undefined;
    const watch = (reg: ServiceWorkerRegistration) => {
      if (reg.waiting && navigator.serviceWorker.controller) setWaiting(reg.waiting);
      reg.addEventListener("updatefound", () => {
        const next = reg.installing;
        next?.addEventListener("statechange", () => {
          if (next.state === "installed" && navigator.serviceWorker.controller) setWaiting(next);
        });
      });
    };
    navigator.serviceWorker.register("/sw.js", { scope: "/", updateViaCache: "none" })
      .then((reg) => { registration = reg; watch(reg); })
      .catch(() => { /* registration failures are non-fatal */ });

    const onControllerChange = () => {
      if (!requested.current || reloaded.current) return; // never loop
      reloaded.current = true;
      window.location.reload();
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);

    // Messages from the worker: open a deep link, or replay the offline queue.
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === "NAVIGATE" && typeof event.data.link === "string" && event.data.link.startsWith("/")) router.push(event.data.link);
      if (event.data?.type === "FLUSH_QUEUE") void flushQueue();
    };
    navigator.serviceWorker.addEventListener("message", onMessage);

    // Look for a new version when the app comes back to the foreground and every 30 minutes.
    const check = () => { if (document.visibilityState === "visible") registration?.update().catch(() => {}); };
    document.addEventListener("visibilitychange", check);
    const timer = window.setInterval(check, 30 * 60 * 1000);
    return () => {
      navigator.serviceWorker.removeEventListener("controllerchange", onControllerChange);
      navigator.serviceWorker.removeEventListener("message", onMessage);
      document.removeEventListener("visibilitychange", check);
      window.clearInterval(timer);
    };
  }, [router]);

  if (!waiting) return null;
  return (
    <div role="status" className="fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+5rem)] z-50 mx-auto flex max-w-md items-center gap-3 rounded-xl bg-slate-900 px-4 py-3 text-sm text-white shadow-xl md:bottom-6">
      <RefreshCw size={16} className="shrink-0 text-amber-300" />
      <p className="flex-1">A new version of Nypun HRMS is ready. Save any open form, then update.</p>
      <button className="rounded-lg bg-white px-3 py-1.5 font-semibold text-slate-900" onClick={() => { requested.current = true; waiting.postMessage({ type: "SKIP_WAITING" }); }}>Update now</button>
      <button aria-label="Later" className="rounded p-1 text-white/70 hover:text-white" onClick={() => setWaiting(null)}><X size={16} /></button>
    </div>
  );
}

type BeforeInstallPromptEvent = Event & { prompt: () => Promise<void>; userChoice: Promise<{ outcome: "accepted" | "dismissed" }> };

function isStandalone() {
  return window.matchMedia("(display-mode: standalone)").matches || window.matchMedia("(display-mode: minimal-ui)").matches || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/**
 * "Install app": uses the browser's install prompt where it exists (Chrome,
 * Edge, Android), shows Add-to-Home-Screen steps on iPhone/iPad, and hides
 * itself once installed. The prompt is only ever shown on a click.
 */
export function InstallButton({ className }: { className?: string }) {
  const [prompt, setPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [installed, setInstalled] = useState(true);
  const [ios, setIos] = useState(false);
  const [help, setHelp] = useState(false);

  useEffect(() => {
    setInstalled(isStandalone());
    const ua = navigator.userAgent;
    setIos(/iphone|ipad|ipod/i.test(ua) || (/macintosh/i.test(ua) && navigator.maxTouchPoints > 1));
    const onPrompt = (e: Event) => { e.preventDefault(); setPrompt(e as BeforeInstallPromptEvent); };
    const onInstalled = () => { setInstalled(true); setPrompt(null); toast.success("Nypun HRMS installed"); };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => { window.removeEventListener("beforeinstallprompt", onPrompt); window.removeEventListener("appinstalled", onInstalled); };
  }, []);

  if (installed || (!prompt && !ios)) return null;
  return (
    <>
      <button
        className={className}
        onClick={async () => {
          if (!prompt) { setHelp(true); return; }
          await prompt.prompt();
          await prompt.userChoice.catch(() => null);
          setPrompt(null); // the event can be used once
        }}
      >
        <Download size={14} /> Install app
      </button>
      <Modal open={help} onClose={() => setHelp(false)} title="Install Nypun HRMS">
        <ol className="list-decimal space-y-2 pl-5 text-sm text-slate-600">
          <li>Open this page in <b>Safari</b>.</li>
          <li>Tap <Share size={14} className="inline" /> <b>Share</b> in the toolbar.</li>
          <li>Choose <b>Add to Home Screen</b>, then <b>Add</b>.</li>
        </ol>
        <p className="mt-3 text-xs text-slate-500">It then opens full screen like an app. You stay signed in on this device until you sign out.</p>
      </Modal>
    </>
  );
}

/** Thin banner while offline; a short "back online" note when it returns. */
export function NetworkStatus() {
  const [online, setOnline] = useState(true);
  const [back, setBack] = useState(false);
  useEffect(() => {
    setOnline(navigator.onLine);
    const up = () => { setOnline(true); setBack(true); window.setTimeout(() => setBack(false), 3000); void flushQueue(); };
    const down = () => { setOnline(false); setBack(false); };
    window.addEventListener("online", up);
    window.addEventListener("offline", down);
    return () => { window.removeEventListener("online", up); window.removeEventListener("offline", down); };
  }, []);
  if (online && !back) return null;
  return (
    <div role="status" className={`sticky top-0 z-40 flex items-center justify-center gap-2 px-3 py-1.5 text-xs font-medium ${online ? "bg-emerald-600 text-white" : "bg-amber-500 text-amber-950"}`}>
      {online ? <><Wifi size={13} /> Back online — syncing</> : <><CloudOff size={13} /> You&apos;re offline. Screens show what was already loaded; leave and expense requests are kept and sent when you reconnect.</>}
    </div>
  );
}

/** Pending / refused offline requests, with retry and discard. */
export function SyncStatus({ owner, dark = false }: { owner: string; dark?: boolean }) {
  const [items, setItems] = useState<QueueItem[]>([]);
  const [open, setOpen] = useState(false);
  const refresh = useCallback(async () => setItems(await listQueue()), []);

  useEffect(() => {
    void setOfflineOwner(owner).then(refresh).then(() => flushQueue()).then((r) => {
      if (r.sent) toast.success(`${r.sent} offline request${r.sent > 1 ? "s" : ""} sent`);
      if (r.failed) toast.error(`${r.failed} offline request${r.failed > 1 ? "s were" : " was"} refused — open the sync list`);
    });
    window.addEventListener(QUEUE_EVENT, refresh);
    return () => window.removeEventListener(QUEUE_EVENT, refresh);
  }, [owner, refresh]);

  if (!items.length) return null;
  const failed = items.filter((i) => i.state === "failed").length;
  return (
    <>
      <button onClick={() => setOpen(true)} className={`flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs font-medium ${failed ? "bg-red-100 text-red-800" : dark ? "bg-white/15 text-white" : "bg-amber-100 text-amber-900"}`}>
        <RefreshCw size={13} /> {failed ? `${failed} not sent` : `${items.length} waiting to sync`}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title="Offline requests">
        <ul className="space-y-2 text-sm">
          {items.map((item) => (
            <li key={item.id} className="rounded-lg border border-slate-200 p-3">
              <p className="font-medium text-slate-800">{item.label}</p>
              <p className="text-xs text-slate-500">Saved {new Date(item.createdAt).toLocaleString("en-IN")} · {item.state === "failed" ? "Refused by the server" : "Waiting for a connection"}</p>
              {item.lastError && <p className="mt-1 text-xs text-red-700">{item.lastError}</p>}
              <div className="mt-2 flex gap-2">
                <button className="btn-secondary !py-1 text-xs" onClick={() => void retryQueued(item.id)}>Retry now</button>
                <button className="btn-secondary !py-1 text-xs" onClick={() => { if (window.confirm(`Discard "${item.label}"? It was not sent.`)) void discardQueued(item.id); }}>Discard</button>
              </div>
            </li>
          ))}
        </ul>
        <p className="mt-3 text-xs text-slate-500">Nothing here has reached the server yet. Items are sent in order with a one-time key, so a retry never creates a duplicate.</p>
      </Modal>
    </>
  );
}

function urlBase64ToUint8Array(base64: string) {
  const padded = base64.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (base64.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

/**
 * Notification opt-in. Permission is requested only from this button (never
 * on page load); the subscription is renewed silently on later visits.
 */
export function PushToggle({ className }: { className?: string }) {
  const [state, setState] = useState<"hidden" | "off" | "on" | "blocked" | "busy">("hidden");
  const [key, setKey] = useState<string | null>(null);

  useEffect(() => {
    if (!("serviceWorker" in navigator) || !("PushManager" in window) || !("Notification" in window)) return;
    let cancelled = false;
    (async () => {
      const res = await fetch("/api/push").then((r) => (r.ok ? r.json() : null)).catch(() => null) as { enabled: boolean; publicKey: string | null } | null;
      if (cancelled || !res?.enabled || !res.publicKey) return;
      setKey(res.publicKey);
      if (Notification.permission === "denied") return setState("blocked");
      const reg = await navigator.serviceWorker.getRegistration();
      const sub = await reg?.pushManager.getSubscription();
      if (sub && Notification.permission === "granted") {
        // Re-register each visit: covers a rotated subscription and a user switch on a shared device.
        await fetch("/api/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub.toJSON()) }).catch(() => {});
        if (!cancelled) setState("on");
      } else if (!cancelled) setState("off");
    })();
    return () => { cancelled = true; };
  }, []);

  if (state === "hidden") return null;
  async function enable() {
    if (!key) return;
    setState("busy");
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") { setState(permission === "denied" ? "blocked" : "off"); return; }
      const reg = await navigator.serviceWorker.ready;
      const sub = (await reg.pushManager.getSubscription()) ?? await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) });
      const res = await fetch("/api/push", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(sub.toJSON()) });
      if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? "Could not turn on notifications");
      setState("on");
      toast.success("Notifications are on for this device");
    } catch (e) {
      setState("off");
      toast.error(e instanceof Error ? e.message : "Could not turn on notifications");
    }
  }
  async function disable() {
    setState("busy");
    const reg = await navigator.serviceWorker.getRegistration();
    const sub = await reg?.pushManager.getSubscription();
    await fetch("/api/push", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub?.endpoint }) }).catch(() => {});
    await sub?.unsubscribe().catch(() => false);
    setState("off");
    toast.info("Notifications are off for this device");
  }
  if (state === "blocked") return <p className="px-3 text-[11px] text-brand-200">Notifications are blocked in this browser&apos;s site settings.</p>;
  return (
    <button className={className} disabled={state === "busy"} onClick={state === "on" ? disable : enable}>
      {state === "on" ? <><BellOff size={15} /> Turn off notifications</> : <><Bell size={15} /> Turn on notifications</>}
    </button>
  );
}

/** Sign-out cleanup for this device: push subscription, offline data, caches, badge. */
export async function clearDeviceData() {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    const sub = await reg?.pushManager?.getSubscription();
    if (sub) {
      // Before the session ends, so the server forgets this endpoint for this user.
      await fetch("/api/push", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
      await sub.unsubscribe().catch(() => false);
    }
  } catch {
    /* no worker */
  }
  await clearOfflineData();
  navigator.serviceWorker?.controller?.postMessage({ type: "PURGE_PRIVATE_DATA" });
  if ("caches" in window) await caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith("nypunhrms-") && !k.startsWith("nypunhrms-attendance-")).map((k) => caches.delete(k)))).catch(() => {});
  (navigator as Navigator & { clearAppBadge?: () => Promise<void> }).clearAppBadge?.().catch(() => {});
}
