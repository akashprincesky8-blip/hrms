"use client";

/**
 * Office kiosk screen.
 *
 * One shared phone/tablet at the office door runs this screen. An employee
 * walks up, looks at the camera, and the screen shows who was recognised and
 * whether they are checking in or out. A device registered as IN-only or
 * OUT-only records just that punch (one phone at the gate for check-in,
 * another for check-out); a BOTH device decides from the day's punches.
 *
 * Design constraints:
 *  - The camera frame never leaves the device; only a 128-number descriptor.
 *  - The device never holds face templates: the server identifies the face
 *    (1:N), issues a single-use punch code, and re-checks the face on punch.
 *  - The device key lives in localStorage on this one device and is entered by
 *    an admin during setup. It is not an employee credential.
 *  - Every punch is re-verified on the server (template, geofence, shift rules,
 *    payroll lock, leave/gate-pass blocks) before anything is recorded.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, CameraOff, CheckCircle2, Clock3, Fingerprint, Loader2, LogIn, LogOut, RefreshCw, ShieldCheck, XCircle } from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
import { captureFace, freshDevicePosition, loadEnrolled, startCamera, stopCamera, type FaceCapture, type KioskRosterEntry } from "@/lib/face-client";
import { Badge } from "@/components/ui";

const KEY_STORAGE = "nypun.kiosk.key";

interface KioskInfo {
  device: { code: string; label: string; requireFace: boolean; allowBuddy: boolean; requiresLocation?: boolean; direction?: "IN" | "OUT" | "BOTH" };
  policy: { matchThreshold: number; minimumQuality: number; buddyPunch: boolean; passkeyRequired: boolean };
  timezone: string;
  today: string;
  /** Set when more faces are enrolled than this device downloads. */
  rosterTruncated?: boolean;
  employeesTruncated?: boolean;
  enrolledFaces?: number;
  rosterLimit?: number;
}

/** What the server answered for a scanned face. */
interface Identified {
  identity: string;
  slip: string;
  moment: "IN" | "OUT";
  templateId: string;
  similarity: number;
  employee: { id: string; name: string; code: string };
}

type Phase = "idle" | "scanning" | "saving" | "done" | "error";

interface PunchResponse {
  ok: boolean;
  moment: "IN" | "OUT";
  record?: { checkInAt?: string | null; checkOutAt?: string | null; lateMinutes?: number; workedMinutes?: number; status?: string };
  presence?: { note?: string | null } | null;
  missedIn?: boolean;
  message?: string;
  today?: string;
}

export default function KioskScreen() {
  const [deviceKey, setDeviceKey] = useState("");
  const [keyDraft, setKeyDraft] = useState("");
  const [info, setInfo] = useState<KioskInfo | null>(null);
  const [roster, setRoster] = useState<KioskRosterEntry[]>([]);
  const [phase, setPhase] = useState<Phase>("idle");
  const [message, setMessage] = useState("");
  const [match, setMatch] = useState<{ employee: { name: string; code: string }; similarity: number } | null>(null);
  const [result, setResult] = useState<PunchResponse | null>(null);
  // Set after mount only, so the server render never disagrees with the browser clock.
  const [now, setNow] = useState<Date | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const busy = useRef(false);

  // Remember the device key on this one phone only.
  useEffect(() => {
    const stored = window.localStorage.getItem(KEY_STORAGE) ?? "";
    if (stored) setDeviceKey(stored);
  }, []);

  useEffect(() => {
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const loadKiosk = useCallback(async (key: string) => {
    setMessage("");
    try {
      // The device check first: a wrong or disabled key must show the
      // server's "not registered" reason, not a roster loading error.
      const infoRes = await fetch("/api/punch", { headers: { "x-device-key": key } });
      if (!infoRes.ok) throw new Error((await infoRes.json().catch(() => ({}))).error || "This device is not registered");
      const rows = await loadEnrolled(key);
      setInfo((await infoRes.json()) as KioskInfo);
      setRoster(rows);
      setDeviceKey(key);
      window.localStorage.setItem(KEY_STORAGE, key);
    } catch (error) {
      window.localStorage.removeItem(KEY_STORAGE);
      setDeviceKey("");
      setInfo(null);
      setMessage(error instanceof Error ? error.message : "Could not reach the server");
    }
  }, []);

  useEffect(() => {
    if (deviceKey) void loadKiosk(deviceKey);
  }, [deviceKey, loadKiosk]);

  useEffect(() => {
    // A kiosk must not sleep mid-shift, and the roster should be refreshed at
    // least once an hour (new enrolments / resignations).
    let timer: number | undefined;
    const refresh = () => {
      if (deviceKey && !busy.current) {
        loadEnrolled(deviceKey).then(setRoster).catch(() => undefined);
      }
      timer = window.setTimeout(refresh, 30 * 60 * 1000);
    };
    timer = window.setTimeout(refresh, 30 * 60 * 1000);
    return () => window.clearTimeout(timer);
  }, [deviceKey]);

  useEffect(() => {
    // Heartbeat while /clock is open, so HR sees this phone as online on the
    // Attendance devices page even when nobody has scanned for a while. A
    // phone that is switched off, closed or offline stops sending it.
    if (!deviceKey) return;
    let timer: number | undefined;
    let stopped = false;
    let sending = false;
    const beat = async () => {
      if (sending) return;
      sending = true;
      window.clearTimeout(timer);
      let everyMin = 5;
      try {
        const res = await fetch("/api/devices/heartbeat", { method: "POST", headers: { "x-device-key": deviceKey } });
        const body = res.ok ? ((await res.json()) as { heartbeatIntervalMin?: number }) : null;
        // Twice per interval: one lost beat never shows the phone offline.
        if (body?.heartbeatIntervalMin) everyMin = Math.min(5, Math.max(1, body.heartbeatIntervalMin / 2));
      } catch {
        // No network: try again on the next beat.
      }
      sending = false;
      if (!stopped) timer = window.setTimeout(() => void beat(), everyMin * 60 * 1000);
    };
    const onWake = () => { if (document.visibilityState === "visible") void beat(); };
    void beat();
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("online", onWake);
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("online", onWake);
    };
  }, [deviceKey]);

  useEffect(() => () => { if (videoRef.current) stopCamera(videoRef.current); }, []);

  function reset(keepMessage = false) {
    setMatch(null);
    setResult(null);
    setPhase("idle");
    if (!keepMessage) setMessage("");
  }

  /** IN or OUT when this phone is registered for one direction only. */
  const fixed = info?.device.direction === "IN" || info?.device.direction === "OUT" ? info.device.direction : null;

  async function scan(chosen?: "IN" | "OUT") {
    if (!videoRef.current || !info || busy.current) return;
    busy.current = true;
    setMessage("");
    setResult(null);
    setMatch(null);
    setPhase("scanning");
    try {
      streamRef.current = await startCamera(videoRef.current);
      // Two short attempts: people blink, look down, or the first frame is dark.
      let captured: FaceCapture | null = null;
      for (let attempt = 0; attempt < 2; attempt++) {
        const frame = await captureFace(videoRef.current);
        if (frame.quality >= info.policy.minimumQuality) {
          captured = frame;
          break;
        }
        setMessage(`Hold still — image quality ${frame.quality}% (need ${info.policy.minimumQuality}%)`);
      }
      if (videoRef.current) stopCamera(videoRef.current);
      if (!captured) throw new Error("Could not capture a clear face. Try again.");
      await submit(captured, chosen);
    } catch (error) {
      if (videoRef.current) stopCamera(videoRef.current);
      setPhase("error");
      setMessage(error instanceof Error ? error.message : "Face scan failed");
    } finally {
      busy.current = false;
    }
  }

  async function submit(captured: FaceCapture, chosen?: "IN" | "OUT") {
    if (!info) return;
    setPhase("saving");
    const capturedAt = new Date().toISOString();
    try {
      // The server finds whose face this is and whether it is an IN or OUT
      // (fixed by this phone's direction, or the button pressed, else the
      // day's punches), and issues the single-use punch code the punch below
      // must carry.
      const identified = (await callJson("/api/punch", {
        action: "identify",
        descriptor: captured.descriptor,
        quality: captured.quality,
        capturedAt,
        ...(fixed ?? chosen ? { moment: fixed ?? chosen } : {}),
      })) as unknown as Identified;
      setMatch({ employee: identified.employee, similarity: identified.similarity });
      // A geofenced office needs this device's current position.
      const position = info.device.requiresLocation ? await freshDevicePosition() : null;
      if (info.device.requiresLocation && !position) {
        throw new Error("This device needs its location to record punches. Allow location access and try again.");
      }
      // Company policy may demand a passkey on every punch: fetch a
      // KIOSK_PUNCH challenge for this employee and let the authenticator
      // (this device's fingerprint/face unlock) produce the assertion.
      let passkey: unknown;
      if (info.policy.passkeyRequired) {
        const res = await fetch(`/api/punch/passkey?code=${encodeURIComponent(identified.employee.code)}`, {
          headers: { "x-device-key": deviceKey },
        });
        const data = await res.json().catch(() => ({})) as { error?: string; options?: Parameters<typeof startAuthentication>[0]["optionsJSON"] };
        if (!res.ok || !data.options) throw new Error(data.error || "Passkey verification is required for this punch");
        passkey = await startAuthentication({ optionsJSON: data.options });
      }
      const punch = await callJson("/api/punch", {
        action: "punch",
        identity: identified.identity,
        slip: identified.slip,
        moment: identified.moment,
        evidence: {
          method: "FACE",
          descriptor: captured.descriptor,
          quality: captured.quality,
          capturedAt,
          templateId: identified.templateId,
          stationId: info.device.code,
        },
        ...(position ?? {}),
        ...(passkey ? { passkey } : {}),
      });
      setResult(punch as unknown as PunchResponse);
      setPhase("done");
      window.setTimeout(() => reset(true), 8000);
    } catch (error) {
      setPhase("error");
      setMessage(error instanceof Error ? error.message : "Punch failed");
    }
  }

  async function callJson(url: string, body: unknown) {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-device-key": deviceKey },
      body: JSON.stringify(body),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || "Request failed");
    return data as Record<string, unknown>;
  }

  async function verifyCoworker() {
    if (!info?.device.allowBuddy) return;
    setMessage("Ask HR/Manager to enter their code, then look at the camera together.");
  }

  if (!info) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md flex-col justify-center gap-4 p-6">
        <div className="rounded-2xl bg-indigo-950 p-6 text-white">
          <div className="flex items-center gap-2 text-sm text-indigo-200"><ShieldCheck size={16} /> Office attendance device</div>
          <h1 className="mt-2 text-2xl font-bold">Set up this phone</h1>
          <p className="mt-1 text-sm text-indigo-200">
            Paste the device key that HR generated under Settings → Face attendance &amp; devices. This key stays on this phone.
          </p>
        </div>
        <label className="block text-sm font-medium text-slate-700">
          Device key
          <input
            className="input mt-1 font-mono text-xs"
            value={keyDraft}
            placeholder="pdev_..."
            autoComplete="off"
            onChange={(e) => setKeyDraft(e.target.value.trim())}
          />
        </label>
        {message && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{message}</p>}
        <button className="btn-primary" disabled={!keyDraft} onClick={() => void loadKiosk(keyDraft)}>
          <ShieldCheck size={16} /> Activate this device
        </button>
        <p className="text-center text-xs text-slate-400">
          The camera is used on this phone only. Photos are never uploaded — only a mathematical face signature is checked.
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-dvh max-w-md flex-col gap-4 p-4">
      <header className="flex items-center justify-between rounded-2xl bg-indigo-950 px-4 py-3 text-white">
        <div>
          <p className="text-xs text-indigo-200">{info.device.label}</p>
          <p className="font-mono text-2xl font-bold tabular-nums">{now ? now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true, timeZone: info.timezone }) : "\u00a0"}</p>
        </div>
        <button
          className="rounded-lg p-2 text-indigo-200 hover:bg-white/10"
          aria-label="Refresh enrolled faces"
          onClick={() => void loadKiosk(deviceKey)}
        >
          <RefreshCw size={18} />
        </button>
      </header>

      {fixed && (
        <div
          className={`flex items-center justify-center gap-2 rounded-2xl py-3 text-xl font-bold tracking-wide text-white ${fixed === "IN" ? "bg-emerald-600" : "bg-rose-600"}`}
          data-testid="kiosk-direction"
        >
          {fixed === "IN" ? <LogIn size={24} /> : <LogOut size={24} />} {fixed === "IN" ? "CHECK-IN" : "CHECK-OUT"}
        </div>
      )}

      <section className="relative overflow-hidden rounded-2xl border border-slate-200 bg-slate-900">
        <video ref={videoRef} playsInline muted className="aspect-[4/3] w-full bg-slate-900 object-cover" />
        {phase === "idle" && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-slate-900/70 text-white">
            <Camera size={40} className="text-indigo-300" />
            <p className="text-sm">Look at the camera and tap below</p>
          </div>
        )}
        {(phase === "scanning" || phase === "saving") && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-slate-900/70 text-white">
            <Loader2 size={36} className="animate-spin text-indigo-300" />
            <p className="text-sm">{phase === "scanning" ? "Reading your face…" : "Recording your punch…"}</p>
          </div>
        )}
        {(phase === "saving" || phase === "done") && match && (
          <div className="absolute inset-x-0 bottom-0 bg-slate-900/80 p-3 text-white">
            <p className="text-lg font-semibold">{match.employee.name}</p>
            <p className="text-xs text-slate-300">{match.employee.code} · match {(match.similarity * 100).toFixed(0)}%</p>
          </div>
        )}
      </section>

      {phase === "done" && result && (
        <section className={`rounded-2xl p-4 ${result.missedIn ? "bg-amber-50 text-amber-900" : "bg-emerald-50 text-emerald-900"}`} role="status" aria-live="polite">
          <div className="flex items-center gap-2">
            <CheckCircle2 size={22} />
            <p className="text-lg font-semibold">
              {result.missedIn ? "Checkout noted" : result.moment === "IN" ? "Checked in" : "Checked out"}
            </p>
          </div>
          {result.record?.lateMinutes ? <p className="mt-1 text-sm">Late by {result.record.lateMinutes} min — you can request extra time in the app.</p> : null}
          {result.record?.workedMinutes ? <p className="mt-1 text-sm">Worked {Math.floor(result.record.workedMinutes / 60)}h {result.record.workedMinutes % 60}m today.</p> : null}
          {result.missedIn && <p className="mt-1 text-sm">{result.message ?? "HR has been notified to review your attendance."}</p>}
          {result.presence?.note && <p className="mt-2 text-xs opacity-70">{result.presence.note}</p>}
        </section>
      )}

      {phase === "error" && (
        <section className="rounded-2xl bg-red-50 p-4 text-red-800" role="alert">
          <div className="flex items-center gap-2"><XCircle size={20} /><p className="font-semibold">Not recorded</p></div>
          <p className="mt-1 text-sm">{message}</p>
        </section>
      )}

      {phase !== "error" && message && <p className="text-center text-sm text-slate-500">{message}</p>}

      <div className="mt-auto space-y-2 pb-[env(safe-area-inset-bottom)]">
        <button
          className={`w-full py-4 text-base ${fixed === "IN" ? "btn-primary !bg-emerald-600 hover:!bg-emerald-700" : fixed === "OUT" ? "btn-primary !bg-rose-600 hover:!bg-rose-700" : "btn-primary"}`}
          disabled={phase === "scanning" || phase === "saving"}
          onClick={() => void scan()}
        >
          <Camera size={20} />{" "}
          {phase === "error" ? "Try again" : fixed === "IN" ? "Scan face to check in" : fixed === "OUT" ? "Scan face to check out" : "Scan face to punch"}
        </button>
        {(!fixed || info.device.allowBuddy) && (
          <div className="flex gap-2">
            {!fixed && (
              <>
                <button className="btn-secondary flex-1" disabled={phase === "scanning" || phase === "saving"} onClick={() => void scan("IN")}>
                  <LogIn size={16} /> In
                </button>
                <button className="btn-secondary flex-1" disabled={phase === "scanning" || phase === "saving"} onClick={() => void scan("OUT")}>
                  <LogOut size={16} /> Out
                </button>
              </>
            )}
            {info.device.allowBuddy && (
              <button className="btn-secondary flex-1" onClick={() => void verifyCoworker()}>
                <Fingerprint size={16} /> Buddy
              </button>
            )}
          </div>
        )}
        {(info.rosterTruncated || info.employeesTruncated) && (
          <p role="alert" className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            Only the first {info.rosterLimit ?? roster.length} of {info.enrolledFaces ?? "the"} enrolled faces are loaded on this device. Ask HR to split employees across more devices.
          </p>
        )}
        <p className="flex items-center justify-center gap-1 text-center text-[11px] text-slate-400">
          <Clock3 size={12} /> {roster.length} faces enrolled · {Math.round(info.policy.matchThreshold * 100)}% threshold
          {info.device.requireFace && <Badge tone="green">face required</Badge>}
        </p>
        <button className="mx-auto block text-[11px] text-slate-300 underline" onClick={() => { window.localStorage.removeItem(KEY_STORAGE); setDeviceKey(""); setInfo(null); }}>
          <CameraOff size={12} className="mr-1 inline" /> Reset this device
        </button>
      </div>
    </main>
  );
}
