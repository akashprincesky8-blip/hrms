"use client";

/**
 * Shared attendance terminal — the app for everyone.
 *
 * One phone or tablet kept at the office/gate. Any employee can walk up and
 * punch in or out **without owning a phone**: employee code + PIN, then one big
 * button. Colleagues who do have a phone still use this screen when they left
 * it at home; the rest of the office uses the face kiosk or their own HRMS app.
 *
 * Modes
 *  - `pin`    : employee code + PIN (this screen's default)
 *  - `kiosk`  : face scan on the same device (delegated to the kiosk screen)
 *  - `self`   : the signed-in employee punching from their own account
 *
 * The PIN only ever produces a short *punch-only* session; HRMS pages and
 * admin features stay behind a password. After each punch the session is
 * closed automatically after a short visible countdown (or at once with
 * "Done — next person"), so the next worker starts clean.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { AlarmClock, CheckCircle2, Delete, Fingerprint, Loader2, LogIn, LogOut, PhoneOff, ScanFace, ShieldCheck, UserRound, XCircle } from "lucide-react";
import { api, post } from "@/lib/client";
import KioskScreen from "@/app/clock/kiosk";
import { Badge } from "@/components/ui";
import { fmtDate, fmtMinutes, fmtTime } from "@/lib/utils";
import { secondsLeft, TERMINAL_EXTRA_TIME_SECONDS, terminalAutoEndSeconds } from "@/lib/terminal-session";
import { canCloseOpenCheckIn } from "@/lib/punch-window";
import { minutesInTimeZone } from "@/lib/utils";

/** New PINs have 6 to 8 digits; older 4-digit PINs still sign in until reset. */
const NEW_PIN_MIN = 6;

type Mode = "pin" | "kiosk";

interface Identified {
  /** Empty when the terminal already holds a punch session for this employee. */
  challenge?: string;
  employee: { code: string; name: string };
  /** Set when the PIN used is shorter than new PINs (still valid until reset). */
  pinUpgrade?: boolean;
  notice?: string;
}

interface TodayState {
  checkedInAt: string | null;
  checkedOutAt: string | null;
  lateMinutes: number;
  status: string | null;
}

interface PunchResult {
  moment: "IN" | "OUT";
  inAt?: string | null;
  outAt?: string | null;
  workedMinutes?: number;
  lateMinutes?: number;
  presenceNote?: string | null;
}

interface ExtraTime {
  eligible: boolean;
  /** Shift start date of the record checked out (the previous day for a night shift). */
  date?: string;
  extraMinutes: number;
  requestableMinutes: number;
  minimumMinutes: number;
  reason: string | null;
  existing: { status: string; approvedMinutes: number } | null;
}

export default function AttendanceTerminal({
  initialSession,
}: {
  initialSession?: { name: string; employeeId?: string; employeeCode?: string; loginMethod?: string } | null;
}) {
  const [mode, setMode] = useState<Mode>("pin");
  const [signedInAs, setSignedInAs] = useState(initialSession?.name ?? "");
  const [code, setCode] = useState("");
  const [pin, setPin] = useState("");
  const [identified, setIdentified] = useState<Identified | null>(null);
  const [today, setToday] = useState<TodayState | null>(null);
  const [result, setResult] = useState<PunchResult | null>(null);
  const [extra, setExtra] = useState<ExtraTime | null>(null);
  const [extraReason, setExtraReason] = useState("");
  const [extraSent, setExtraSent] = useState(false);
  const [busy, setBusy] = useState<"" | "identify" | "status" | "punch" | "extra" | "out">("");
  const [error, setError] = useState("");
  // Rendered only after mount: a server-rendered clock never matches the
  // browser's (different instant, locale and timezone) and breaks hydration.
  const [now, setNow] = useState<Date | null>(null);
  const pinRef = useRef<HTMLInputElement>(null);
  /** When the open punch session ends on its own (epoch ms), or null. */
  const [autoEndAt, setAutoEndAt] = useState<number | null>(null);

  useEffect(() => {
    setNow(new Date());
    const timer = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const clear = useCallback(() => {
    setCode("");
    setPin("");
    setIdentified(null);
    setToday(null);
    setResult(null);
    setExtra(null);
    setExtraReason("");
    setExtraSent(false);
    setError("");
  }, []);

  /** A punch session kept on this device resumes straight on the punch card. */
  useEffect(() => {
    if (initialSession?.loginMethod !== "code") return;
    setSignedInAs(initialSession.name);
    setIdentified({ employee: { code: initialSession.employeeCode ?? "", name: initialSession.name } });
    void loadToday().then(setToday).catch(() => undefined);
    // Only on mount: later state changes must not re-trigger a status read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** Close the punch session so the next person at the terminal starts clean. */
  const finish = useCallback(async () => {
    setBusy("out");
    try {
      await post("/api/auth/logout?scope=terminal", {});
    } catch {
      /* the session expires on its own; never block the next worker */
    }
    setSignedInAs("");
    setBusy("");
    clear();
    if (pinRef.current) pinRef.current.focus();
  }, [clear]);

  // A signed-in terminal must never wait for the next worker: count down after
  // a punch (longer while the extra-time form is open, and when no punch was
  // made yet) and end only the terminal session when it reaches zero.
  const extraTimeOpen = !!(result?.moment === "OUT" && extra?.eligible && !extraSent);
  useEffect(() => {
    if (!identified) {
      setAutoEndAt(null);
      return;
    }
    setAutoEndAt(Date.now() + terminalAutoEndSeconds({ punched: !!result, extraTimeOpen }) * 1000);
  }, [identified, result, extraTimeOpen, error]);
  const autoEndIn = identified ? secondsLeft(autoEndAt, now ? now.getTime() : null) : null;
  useEffect(() => {
    if (autoEndIn === 0 && busy === "") void finish();
  }, [autoEndIn, busy, finish]);

  async function identify() {
    setBusy("identify");
    setError("");
    setResult(null);
    try {
      // A terminal opened as /attendance-app?company=CODE only signs in that company's employees.
      const companyCode = new URLSearchParams(window.location.search).get("company")?.trim();
      const data = await post<Identified>("/api/attendance/terminal", { action: "identify", code: code.trim(), pin, ...(companyCode ? { companyCode } : {}) });
      const session = await post<{ user: { employeeId?: string; name: string } }>("/api/attendance/terminal", { action: "sign-in", challenge: data.challenge });
      setSignedInAs(session.user.name);
      setIdentified(data);
      setPin("");
      setBusy("status");
      const state = await loadToday();
      setToday(state);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not sign you in");
      setPin("");
    }
    setBusy("");
  }

  /** Read today's record for the signed-in employee (scoped to their session). */
  async function loadToday(): Promise<TodayState> {
    type Row = { date: string; checkInAt: string | null; checkOutAt: string | null; lateMinutes: number; status: string; shiftType?: { startTime: string; endTime: string } | null };
    const data = await api<{ todayRecord: Row | null; openRecord: Row | null; today?: string; timezone?: string }>("/api/attendance?self=1");
    // An open check-in from yesterday that a checkout can no longer close (a
    // forgotten day-shift checkout) is HR's to regularize: offer today's
    // check-in instead of a checkout the server would refuse.
    const open = data.openRecord;
    const nowDate = new Date();
    const closable = open && data.today && data.timezone
      ? canCloseOpenCheckIn(
        { date: new Date(open.date), checkInAt: open.checkInAt ? new Date(open.checkInAt) : null, checkOutAt: open.checkOutAt ? new Date(open.checkOutAt) : null, shift: open.shiftType ?? null },
        new Date(`${data.today}T00:00:00.000Z`), nowDate, minutesInTimeZone(nowDate, data.timezone),
      )
      : !!open;
    const record = (closable ? open : null) ?? data.todayRecord;
    return {
      checkedInAt: record?.checkInAt ?? null,
      checkedOutAt: record?.checkOutAt ?? null,
      lateMinutes: record?.lateMinutes ?? 0,
      status: record?.status ?? null,
    };
  }

  function coords(): Promise<{ lat: number; lng: number; accuracy: number } | Record<string, never>> {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve({});
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy }),
        () => resolve({}),
        { timeout: 8000, enableHighAccuracy: true, maximumAge: 0 },
      );
    });
  }

  async function punch(moment: "IN" | "OUT") {
    // A check-out within 5 minutes of the check-in is usually a wrong button.
    const since = today?.checkedInAt ? Date.now() - new Date(today.checkedInAt).getTime() : -1;
    if (moment === "OUT" && since >= 0 && since < 5 * 60_000) {
      const minutes = Math.floor(since / 60_000);
      const ago = minutes < 1 ? "less than a minute" : `${minutes} minute${minutes === 1 ? "" : "s"}`;
      if (!window.confirm(`You checked in ${ago} ago. Check out now? A day this short is not counted as worked.`)) return;
    }
    setBusy("punch");
    setError("");
    try {
      const position = await coords();
      const response = await post<{ record?: { checkInAt?: string | null; checkOutAt?: string | null; workedMinutes?: number; lateMinutes?: number }; late?: number; presence?: { note?: string | null } | null }>(
        `/api/attendance/check-${moment === "IN" ? "in" : "out"}`,
        position,
      );
      setResult({
        moment,
        inAt: response.record?.checkInAt ?? (moment === "IN" ? new Date().toISOString() : today?.checkedInAt ?? null),
        outAt: response.record?.checkOutAt ?? null,
        workedMinutes: response.record?.workedMinutes,
        lateMinutes: response.record?.lateMinutes ?? response.late ?? 0,
        presenceNote: response.presence?.note ?? null,
      });
      // Keep the status badge in step with the punch just recorded.
      loadToday().then(setToday).catch(() => undefined);
      if (moment === "OUT") {
        // A worker who stayed past closing time can ask HR for it right here.
        try {
          setExtra(await api<ExtraTime>("/api/attendance/hour-extension", { method: "PATCH" }));
        } catch {
          setExtra(null);
        }
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "Punch failed");
    }
    setBusy("");
  }

  async function sendExtra() {
    if (!extra?.date || extraReason.trim().length < 5) return;
    setBusy("extra");
    setError("");
    try {
      await post("/api/attendance/hour-extension", { action: "request", date: extra.date, reason: extraReason.trim() });
      setExtraSent(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send the request");
    }
    setBusy("");
  }

  const [slip, setSlip] = useState<{ token: string | null; message?: string; employee?: { code: string; name: string } } | null>(null);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetForm, setResetForm] = useState({ token: "", pin: "", confirmPin: "", code: "" });
  const [resetDone, setResetDone] = useState(false);

  /** Ask for an attendance slip: HR confirms it at the desk, then set a new PIN. */
  async function requestSlip(forCode?: string) {
    setError("");
    setBusy("status");
    try {
      const slipCode = (forCode ?? identified?.employee.code ?? code).trim();
      const data = await post<{ token: string | null; message?: string; employee?: { code: string; name: string } }>("/api/attendance/sheet", {
        code: slipCode,
      });
      setSlip(data);
      setResetForm((f) => ({ ...f, token: data.token ?? "", code: slipCode }));
      setResetOpen(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create a slip");
    }
    setBusy("");
  }

  async function resetPin() {
    setError("");
    if (resetForm.pin.length < NEW_PIN_MIN) return setError(`Choose a PIN of ${NEW_PIN_MIN} to 8 digits`);
    if (resetForm.pin !== resetForm.confirmPin) return setError("The two PINs do not match");
    setBusy("extra");
    try {
      await post("/api/attendance/sheet", { action: "reset", token: resetForm.token, pin: resetForm.pin, code: resetForm.code });
      setResetDone(true);
      setSlip(null);
      setResetForm({ token: "", pin: "", confirmPin: "", code: "" });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not change the PIN");
    }
    setBusy("");
  }

  const expect: "IN" | "OUT" = today?.checkedInAt && !today.checkedOutAt ? "OUT" : "IN";

  return (
    <main className="mx-auto flex min-h-dvh max-w-xl flex-col gap-4 px-4 pb-8 pt-4">
      <header className="flex items-center justify-between rounded-2xl bg-indigo-950 px-4 py-3 text-white">
        <div>
          <p className="text-xs text-indigo-200">Attendance terminal</p>
          <p className="font-mono text-2xl font-bold tabular-nums">
            {now ? now.toLocaleTimeString("en-IN", { hour: "2-digit", minute: "2-digit", hour12: true }) : "\u00a0"}
          </p>
          <p className="text-[11px] text-indigo-300">{now ? fmtDate(now) : "\u00a0"}</p>
        </div>
        {mode !== "pin" && (
          <button className="rounded-lg px-2 py-1 text-xs text-indigo-200 underline" onClick={() => { clear(); setMode("pin"); }}>
            Code &amp; PIN
          </button>
        )}
      </header>

      {mode === "kiosk" ? (
        <KioskScreen />
      ) : (
        <>
          {!identified ? (
            <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-card">
              <div className="flex items-center gap-2 text-sm font-semibold text-slate-700">
                <PhoneOff size={16} /> No phone? Punch here.
              </div>
              <label className="block text-sm">
                <span className="mb-1 block text-xs font-medium text-slate-500">Employee code</span>
                <input
                  className="input text-lg uppercase tracking-wide"
                  value={code}
                  autoCapitalize="characters"
                  autoComplete="off"
                  inputMode="text"
                  placeholder="e.g. NYP0042"
                  onChange={(e) => setCode(e.target.value.toUpperCase())}
                  onKeyDown={(e) => e.key === "Enter" && pinRef.current?.focus()}
                />
              </label>
              <label className="block text-sm">
                <span className="mb-1 block text-xs font-medium text-slate-500">PIN</span>
                <input
                  ref={pinRef}
                  className="input text-lg tracking-[0.4em]"
                  value={pin}
                  type="password"
                  autoComplete="off"
                  inputMode="numeric"
                  maxLength={8}
                  placeholder="••••"
                  onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
                  onKeyDown={(e) => e.key === "Enter" && code.trim() && pin.length >= 4 && void identify()}
                />
              </label>
              {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
              {/* Tablets at the gate often have no keyboard: an on-screen pad
                  keeps the terminal usable for a worker with no phone. */}
              <Keypad onDigit={(d) => setPin((p) => (p.length < 8 ? p + d : p))} onDelete={() => setPin((p) => p.slice(0, -1))} />
              <button className="btn-primary w-full py-4 text-base" disabled={busy !== "" || !code.trim() || pin.length < 4} onClick={() => void identify()}>
                {busy === "identify" || busy === "status" ? <Loader2 size={18} className="animate-spin" /> : <UserRound size={18} />} Continue
              </button>
              <p className="text-center text-[11px] text-slate-400">
                PIN not received? Ask HR to issue one, or use the face kiosk below. Your PIN is personal — never share it.
              </p>
              <div className="flex gap-2 pt-1">
                <button className="btn-secondary flex-1" onClick={() => { clear(); setMode("kiosk"); }}>
                  <ScanFace size={16} /> Face scan instead
                </button>
                <button
                  className="btn-secondary flex-1"
                  disabled={busy !== "" || code.trim().length < 1}
                  onClick={() => void requestSlip(code)}
                >
                  <UserRound size={16} /> Forgot PIN
                </button>
              </div>
            </section>
          ) : (
            <section className="space-y-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-card">
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-xs uppercase tracking-wide text-slate-400">{signedInAs ? "Punching as" : "Employee"}</p>
                  <p className="text-lg font-semibold text-slate-800">{identified.employee.name}</p>
                  <p className="font-mono text-xs text-slate-500">{identified.employee.code}</p>
                </div>
                <Badge tone={today?.status === "LATE" ? "amber" : today?.checkedInAt ? "green" : "slate"}>{today?.status ?? (today?.checkedInAt ? "CHECKED IN" : "NOT CHECKED IN")}</Badge>
              </div>

              {identified.pinUpgrade && (
                <p role="note" className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
                  {identified.notice ?? `Your PIN is shorter than ${NEW_PIN_MIN} digits. It still works, but ask HR for a new ${NEW_PIN_MIN}-digit PIN.`}
                </p>
              )}

              {!result && (
                <>
                  <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
                    {today?.checkedInAt ? (
                      <>
                        Checked in at <b>{fmtTime(today.checkedInAt)}</b>
                        {today.checkedOutAt ? <> · already checked out at <b>{fmtTime(today.checkedOutAt)}</b></> : null}
                        {today.lateMinutes > 0 && <> · late {today.lateMinutes} min</>}
                      </>
                    ) : (
                      "No punch recorded today yet."
                    )}
                  </div>
                  {today?.checkedOutAt ? (
                    <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">Your attendance for today is complete. Nothing else to do.</p>
                  ) : (
                    <button
                      className={`w-full py-5 text-lg ${expect === "IN" ? "btn-primary" : "btn-danger"}`}
                      disabled={busy === "punch"}
                      onClick={() => void punch(expect)}
                    >
                      {busy === "punch" ? <Loader2 size={20} className="animate-spin" /> : expect === "IN" ? <LogIn size={20} /> : <LogOut size={20} />}
                      {expect === "IN" ? "Check in now" : "Check out now"}
                    </button>
                  )}
                </>
              )}

              {result && (
                <div className="space-y-2 rounded-lg bg-emerald-50 p-3 text-emerald-900" role="status" aria-live="polite">
                  <p className="flex items-center gap-2 text-lg font-semibold">
                    <CheckCircle2 size={20} /> {result.moment === "IN" ? "Checked in" : "Checked out"}
                  </p>
                  <p className="text-sm">
                    {result.moment === "IN" ? <>In at <b>{fmtTime(result.inAt)}</b></> : <>Out at <b>{fmtTime(result.outAt)}</b></>}
                    {result.moment === "OUT" && result.workedMinutes ? <> · worked <b>{fmtMinutes(result.workedMinutes)}</b></> : null}
                    {result.lateMinutes ? <> · late {result.lateMinutes} min</> : null}
                  </p>
                  {result.presenceNote && <p className="text-[11px] opacity-70">{result.presenceNote}</p>}

                  {result.moment === "OUT" && extra && !extraSent && (
                    <>
                      {extra.eligible ? (
                        <div className="rounded-lg bg-white/70 p-3 text-sm">
                          <p className="flex items-center gap-1 font-medium">
                            <AlarmClock size={15} /> You worked {fmtMinutes(extra.extraMinutes)} beyond your shift.
                          </p>
                          <p className="mt-1 text-xs text-slate-600">
                            Ask HR to approve it — up to {fmtMinutes(extra.requestableMinutes)} can be requested (minimum {extra.minimumMinutes} min).
                          </p>
                          <textarea
                            className="input mt-2"
                            rows={2}
                            placeholder="What did you work on?"
                            value={extraReason}
                            onChange={(e) => {
                              setExtraReason(e.target.value);
                              // Typing keeps the session open for the request.
                              setAutoEndAt(Date.now() + TERMINAL_EXTRA_TIME_SECONDS * 1000);
                            }}
                          />
                          <button className="btn-primary mt-2 w-full" disabled={busy === "extra" || extraReason.trim().length < 5} onClick={() => void sendExtra()}>
                            {busy === "extra" ? <Loader2 size={16} className="animate-spin" /> : <AlarmClock size={16} />} Send extra-time request
                          </button>
                        </div>
                      ) : (
                        <p className="text-xs text-slate-600">{extra.reason ?? (extra.existing ? `The extra-time request for this shift is ${extra.existing.status}.` : "")}</p>
                      )}
                    </>
                  )}
                  {extraSent && <p className="text-sm font-medium">Request sent to HR. You will see the decision with HR.</p>}
                </div>
              )}

              {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

              <div className="flex gap-2">
                <button className="btn-secondary flex-1" disabled={busy === "out"} onClick={() => void finish()}>
                  {busy === "out" ? <Loader2 size={15} className="animate-spin" /> : <XCircle size={15} />} Done — next person
                  {result && autoEndIn !== null ? ` (${autoEndIn}s)` : null}
                </button>
              </div>
              {autoEndIn !== null && (
                <p className="text-center text-xs text-slate-500" aria-live="polite" data-testid="terminal-auto-end">
                  {result ? "Signing out" : "No punch yet — signing out"} in {autoEndIn}s so the next person starts clean.
                </p>
              )}
              <p className="flex items-center gap-1 text-[11px] text-slate-400">
                <ShieldCheck size={12} /> This screen closes your session after every punch. Location is captured only for attendance.
              </p>
            </section>
          )}

          <section className="rounded-2xl border border-dashed border-slate-300 p-4 text-sm text-slate-500">
            <p className="flex items-center gap-2 font-medium text-slate-600">
              <Fingerprint size={16} /> Other ways in
            </p>
            <div className="mt-2 flex flex-wrap gap-2">
              <button className="btn-secondary" onClick={() => { clear(); setMode("kiosk"); }}>
                <ScanFace size={15} /> Face kiosk (shared device key)
              </button>
              <a className="btn-secondary" href="/clock?mode=self">
                <LogIn size={15} /> My own account
              </a>
            </div>
            <p className="mt-2 text-[11px] text-slate-400">
              Face mode needs this phone activated once under Settings → Face attendance &amp; devices. “My own account” is for employees with a smartphone and a password.
            </p>
          </section>
        </>
      )}

      {resetOpen && (
        <section className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50 p-4">
          <p className="text-sm font-semibold text-amber-900">Forgot your PIN? Take this slip to the HR desk</p>
          {resetDone ? (
            <p className="rounded-lg bg-white/70 px-3 py-2 text-sm text-emerald-800">
              PIN changed. Use your new PIN next time — your old PIN and any other open session no longer work.
            </p>
          ) : (
            <>
              {slip?.token ? (
                <>
                  <p className="rounded-lg bg-white px-3 py-4 text-center font-mono text-2xl font-bold tracking-widest text-slate-800">{slip.token}</p>
                  <p className="text-xs text-amber-800">
                    Show this to HR. After HR confirms it (valid 30 minutes), type your new PIN below. Nobody else can use this slip.
                  </p>
                </>
              ) : (
                <p className="rounded-lg bg-white/70 px-3 py-2 text-sm text-amber-900">{slip?.message ?? "Ask HR to check your employee code."}</p>
              )}
              {slip?.token && (
                <div className="grid gap-2 sm:grid-cols-2">
                  <input
                    className="input tracking-[0.2em]"
                    placeholder="New 6–8 digit PIN"
                    aria-label="New PIN (6 to 8 digits)"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={resetForm.pin}
                    onChange={(e) => setResetForm({ ...resetForm, pin: e.target.value.replace(/\D/g, "") })}
                  />
                  <input
                    className="input tracking-[0.2em]"
                    placeholder="Repeat PIN"
                    aria-label="Repeat the new PIN"
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={resetForm.confirmPin}
                    onChange={(e) => setResetForm({ ...resetForm, confirmPin: e.target.value.replace(/\D/g, "") })}
                  />
                </div>
              )}
              {slip?.token && (
                <button className="btn-primary w-full" disabled={busy === "extra"} onClick={() => void resetPin()}>
                  {busy === "extra" ? <Loader2 size={16} className="animate-spin" /> : <ShieldCheck size={16} />} Set my new PIN
                </button>
              )}
            </>
          )}
          <button className="btn-secondary w-full" onClick={() => { setResetOpen(false); setSlip(null); setResetDone(false); }}>
            Close
          </button>
        </section>
      )}

      {mode === "kiosk" && (
        <button className="btn-secondary mx-auto" onClick={() => { clear(); setMode("pin"); }}>
          <UserRound size={15} /> Back to code &amp; PIN
        </button>
      )}
    </main>
  );
}

/** Pad used by the on-screen keypad on tablets without a keyboard. */
export function Keypad({ onDigit, onDelete }: { onDigit: (digit: string) => void; onDelete: () => void }) {
  return (
    <div className="grid grid-cols-3 gap-2">
      {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((digit) => (
        <button key={digit} type="button" className="btn-secondary py-4 text-xl" onClick={() => onDigit(digit)}>
          {digit}
        </button>
      ))}
      <span />
      <button type="button" className="btn-secondary py-4 text-xl" onClick={() => onDigit("0")}>0</button>
      <button type="button" className="btn-secondary py-4" aria-label="Delete last digit" onClick={onDelete}>
        <Delete size={18} />
      </button>
    </div>
  );
}
