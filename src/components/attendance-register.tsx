"use client";

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { LogIn, LogOut, FileEdit, MapPin, Check, X } from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
import { register, api, patch, post } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, statusTone } from "@/components/ui";
import { fmtTime, fmtDate, fmtMinutes, todayISO, currentMonth } from "@/lib/utils";
import HourExtensionPanel from "@/components/hour-extension";
import FaceEnrolment from "@/components/face-enrolment";

const noSubscribe = () => () => {};

interface LateRequest {
  id: string; date: string; reason: string; status: string; requestedMinutes: number; approvedMinutes: number; canReview: boolean;
  attendance: {checkInAt: string; lateMinutes: number; shiftType?: {name: string; startTime: string}; employee: {firstName: string; lastName: string; employeeCode: string}};
}

interface Record {
  own: boolean;
  remainingLate: number;
  adjustedMinutes: number;
  id: string;
  date: string;
  status: string;
  checkInAt: string | null;
  checkOutAt: string | null;
  lateMinutes: number;
  workedMinutes: number;
  otMinutes: number;
  isRegularized: boolean;
  notes: string | null;
  source: string;
  /** A disciplinary suspension day of this employee. */
  suspended?: boolean;
  employee?: { firstName: string; lastName: string; employeeCode: string };
  shiftType?: { name: string } | null;
}

interface Regularization {
  revision: number;
  id: string;
  date: string;
  checkInAt: string;
  checkOutAt: string;
  reason: string;
  status: string;
  own?: boolean;
  canReview?: boolean;
  employee?: { firstName: string; lastName: string; employeeCode: string };
}

/** Week-off and holiday work has no shift start to be late for. */
const offDay = (status: string) => status === "WEEK_OFF" || status === "HOLIDAY";

interface SuspendedEmployee { employeeId: string; employeeCode: string; name: string; days: string[] }
interface EmployeeOption { id: string; employeeCode: string; firstName: string; lastName: string }

/** A self check-out this soon after the check-in asks for confirmation first. */
const QUICK_CHECKOUT_MS = 5 * 60_000;

/** False when the employee cancels a check-out right after checking in (usually a wrong tap). */
function confirmQuickCheckout(checkInAt: string): boolean {
  const since = Date.now() - new Date(checkInAt).getTime();
  if (since < 0 || since >= QUICK_CHECKOUT_MS) return true;
  const minutes = Math.floor(since / 60_000);
  const ago = minutes < 1 ? "less than a minute" : `${minutes} minute${minutes === 1 ? "" : "s"}`;
  return window.confirm(`You checked in ${ago} ago. Check out now? A day this short is not counted as worked.`);
}

/** "1 Jun 2025 to 10 Jun 2025, 15 Jun 2025": consecutive YYYY-MM-DD dates joined into ranges. */
function dayRanges(days: string[]): string {
  const sorted = [...days].sort();
  const ranges: [string, string][] = [];
  for (const day of sorted) {
    const last = ranges[ranges.length - 1];
    if (last && Date.parse(`${day}T00:00:00Z`) - Date.parse(`${last[1]}T00:00:00Z`) === 86_400_000) last[1] = day;
    else ranges.push([day, day]);
  }
  return ranges.map(([a, b]) => (a === b ? fmtDate(a) : `${fmtDate(a)} to ${fmtDate(b)}`)).join(", ");
}

export default function AttendanceRegister({self=false}:{self?:boolean}) {
  const [records, setRecords] = useState<Record[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  const [month, setMonth] = useState(currentMonth());
  // The month comes from the device clock: the server may sit in another time zone, so the
  // titles show it only after hydration (no #418 mismatch around midnight on the 1st).
  const hydrated = useSyncExternalStore(noSubscribe, () => true, () => false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [punching, setPunching] = useState(false);
  const [regOpen, setRegOpen] = useState(false);
  const [todayRec, setTodayRec] = useState<Record | null>(null);
  const [openRec, setOpenRec] = useState<Record | null>(null);
  const [today, setToday] = useState(todayISO());
  const [tz, setTz] = useState<string | undefined>(undefined);
  const [lateRequests,setLateRequests] = useState<LateRequest[]>([]);
  const [adjust,setAdjust] = useState<{id:string;max:number;review:boolean} | null>(null);
  const [lateMessage,setLateMessage] = useState("");
  const [requests, setRequests] = useState<Regularization[]>([]);
  const [reviewing, setReviewing] = useState<string | null>(null);
  const [passkeyRequired, setPasskeyRequired] = useState(false);
  const [suspendedDays, setSuspendedDays] = useState<string[]>([]);
  const [suspendedEmployees, setSuspendedEmployees] = useState<SuspendedEmployee[]>([]);
  // HR/Admin register: optional one-employee filter (the API takes employeeId).
  const [employeeFilter, setEmployeeFilter] = useState("");
  const [employeeOptions, setEmployeeOptions] = useState<EmployeeOption[]>([]);
  // What the server noted on the last punch (e.g. outside the geo-fence).
  const [punchNote, setPunchNote] = useState<string | null>(null);

  const [regForm, setRegForm] = useState({ date: todayISO(), checkIn: "09:00", checkOut: "18:00", reason: "" });
  const [regMsg, setRegMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [data, regularizations, late] = await Promise.all([
        register<{ records: Record[]; isApprover: boolean; todayRecord: Record | null; openRecord: Record | null; today: string; timezone?: string; passkeyRequired?: boolean; suspendedDays?: string[]; suspendedEmployees?: SuspendedEmployee[] }, "records">(`/api/attendance?month=${month}&self=${Number(self)}${!self && employeeFilter ? `&employeeId=${encodeURIComponent(employeeFilter)}` : ""}`, "records"),
        api<{ requests: Regularization[] }>(`/api/attendance/regularize?self=${Number(self)}`),
        api<{ requests: LateRequest[] }>(`/api/attendance/late-adjustments?month=${month}&self=${Number(self)}`),
      ]);
      setLateRequests(late.requests);
      setRecords(data.records);
      setIsApprover(data.isApprover);
      setTodayRec(data.todayRecord);
      setOpenRec(data.openRecord);
      setToday(data.today);
      setTz(data.timezone);
      setPasskeyRequired(!!data.passkeyRequired);
      setSuspendedDays(data.suspendedDays ?? []);
      setSuspendedEmployees(data.suspendedEmployees ?? []);
      setRequests(regularizations.requests);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [month,self,employeeFilter]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!isApprover || employeeOptions.length) return;
    api<{ employees: EmployeeOption[] }>("/api/employees?view=options")
      .then((data) => setEmployeeOptions(data.employees))
      .catch(() => setEmployeeOptions([]));
  }, [isApprover, employeeOptions.length]);

  function getCoords(): Promise<{ lat: number; lng: number; accuracy:number } | undefined> {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(undefined);
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy:pos.coords.accuracy }),
        () => resolve(undefined),
        { timeout: 10000, enableHighAccuracy: true, maximumAge: 0 }
      );
    });
  }

  async function punch(kind: "in" | "out") {
    if (kind === "out" && punchRec?.checkInAt && !confirmQuickCheckout(punchRec.checkInAt)) return;
    setPunching(true);
    setError(null);
    setPunchNote(null);
    try {
      const coords = await getCoords();
      // NB: this file declares its own `Record` interface, so use an index
      // signature rather than the built-in Record<K, V> utility type here.
      const body: { [key: string]: unknown } = { ...(coords ?? {}) };
      // When the company policy demands a passkey, ask this phone's own
      // fingerprint/face unlock for an assertion before posting the punch.
      if (passkeyRequired) {
        const { options } = await api<{ options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/api/webauthn/authenticate");
        body.passkey = await startAuthentication({ optionsJSON: options });
      }
      const result = await post<{ record?: { notes?: string | null } }>(`/api/attendance/check-${kind}`, body);
      setPunchNote(result?.record?.notes ?? null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Punch failed");
    }
    setPunching(false);
  }

  async function submitRegularization() {
    setRegMsg(null);
    try {
      await post("/api/attendance/regularize", regForm);
      setRegOpen(false);
      setRegMsg(null);
      await load();
    } catch (e) {
      setRegMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function saveAdjustment(form: FormData) {
    if (!adjust) return;
    setReviewing(adjust.id);
    setError(null);
    const duration = Number(form.get("duration"));
    const reason = String(form.get("reason"));
    try {
      if (adjust.review) await patch("/api/attendance/late-adjustments", {id:adjust.id,approvedMinutes:duration,note:reason});
      else await post("/api/attendance/late-adjustments", {attendanceId:adjust.id,requestedMinutes:duration,reason});
      setLateMessage(adjust.review ? "Decision recorded" : "Late adjustment sent for review");
      setAdjust(null);
      await load();
    } catch(e) { setError(e instanceof Error ? e.message : "Could not save request"); }
    finally { setReviewing(null); }
  }

  async function reviewRegularization(id: string, status: "APPROVED" | "REJECTED") {
    setReviewing(id);
    setError(null);
    try {
      await patch("/api/attendance/regularize", { id, status, revision:requests.find(r=>r.id===id)?.revision });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not review request");
    } finally {
      setReviewing(null);
    }
  }

  const punchRec = openRec ?? todayRec;
  const checkedIn = !!punchRec?.checkInAt;
  const checkedOut = !!punchRec?.checkOutAt;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Attendance</h1>
          <p className="text-sm text-slate-500">Geo punch-in, late detection and regularization</p>
        </div>
        {!self&&<a href="/clock?mode=self" className="btn-secondary">Open attendance app</a>}
        <div className="flex flex-wrap gap-2">
          {isApprover && (
            <select aria-label="Employee" className="input w-56" value={employeeFilter} onChange={(e) => setEmployeeFilter(e.target.value)}>
              <option value="">All employees</option>
              {employeeOptions.map((o) => <option key={o.id} value={o.id}>{o.employeeCode} — {o.firstName} {o.lastName}</option>)}
            </select>
          )}
          <input type="month" aria-label="Month" value={month} onChange={(e) => setMonth(e.target.value)} className="input w-44" />
        </div>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      {/* Punch card */}
      <Card>
        <div className="flex flex-wrap items-center gap-4">
          <div className="min-w-[220px] flex-1">
            {/* "Today" comes from the clock of whoever renders it: the server's
                time zone can be a day behind the browser's around midnight. */}
            <p suppressHydrationWarning className="text-xs font-medium uppercase tracking-wide text-slate-400">Today · {fmtDate(today)}</p>
            <p className="mt-1 text-sm text-slate-600">
              {checkedIn ? (
                <>
                  Checked in at <b>{fmtTime(punchRec?.checkInAt, tz)}</b>
                  {openRec && !openRec.date.startsWith(today) && <> · Previous day ({fmtDate(openRec.date)})</>}
                  {punchRec && punchRec.adjustedMinutes > 0 && <Badge tone="slate">{punchRec.adjustedMinutes}m excused</Badge>}
                  {punchRec && !punchRec.adjustedMinutes && punchRec.lateMinutes > 0 && !offDay(punchRec.status) && (punchRec.status === "PRESENT"
                    ? <Badge tone="slate">+{punchRec.lateMinutes}m (within grace)</Badge>
                    : <Badge tone="red">Late {punchRec.lateMinutes}m</Badge>)}
                  {checkedOut && <> · Checked out at <b>{fmtTime(punchRec?.checkOutAt, tz)}</b> · Worked <b>{fmtMinutes(punchRec?.workedMinutes ?? 0)}</b></>}
                </>
              ) : (
                "Not checked in yet"
              )}
            </p>
            {(punchNote ?? punchRec?.notes) && (
              <p role="status" className="mt-1 text-xs text-amber-700">{punchNote ?? punchRec?.notes}</p>
            )}
          </div>
          <div className="flex gap-2">
            {!checkedIn && (
              <button onClick={() => punch("in")} disabled={punching} className="btn-primary">
                <LogIn size={16} /> Check in
              </button>
            )}
            {checkedIn && !checkedOut && (
              <button onClick={() => punch("out")} disabled={punching} className="btn-danger">
                <LogOut size={16} /> Check out
              </button>
            )}
            <button onClick={() => setRegOpen(true)} className="btn-secondary">
              <FileEdit size={15} /> Regularize
            </button>
          </div>
        </div>
        <p className="mt-3 flex items-center gap-1.5 text-[11px] text-slate-400">
          <MapPin size={12} /> Punches capture your location (within the site geo-fence) for factory-floor accuracy.
        </p>
      </Card>

      <Card title={isApprover ? "Regularization requests" : "Your regularization requests"} subtitle={isApprover ? "Pending requests from your team, and your own requests (reviewed by someone else)" : undefined}>
        {requests.length === 0 ? (
          <EmptyState title={isApprover ? "No pending regularization requests" : "No regularization requests"} />
        ) : (
          <div className="divide-y divide-slate-100">
            {requests.map((request) => (
              <div key={request.id} className="flex flex-wrap items-center gap-3 py-3">
                <div className="min-w-0 flex-1">
                  {isApprover && (request.own
                    ? <p className="text-sm font-medium">Your request{request.status === "PENDING" && <span className="ml-1 text-xs font-normal text-slate-500">· waiting for review by HR</span>}</p>
                    : <p className="text-sm font-medium">{request.employee?.firstName} {request.employee?.lastName} <span className="text-xs text-slate-400">{request.employee?.employeeCode}</span></p>)}
                  <p className="text-xs text-slate-600">{fmtDate(request.date)} · {fmtTime(request.checkInAt, tz)} – {fmtTime(request.checkOutAt, tz)}</p>
                  <p className="mt-1 text-xs text-slate-500">{request.reason}</p>
                </div>
                <Badge tone={statusTone(request.status)}>{request.status}</Badge>
                {request.canReview && (
                  <div className="flex gap-2">
                    <button className="btn-primary !px-3 !py-1.5" disabled={reviewing !== null} onClick={() => reviewRegularization(request.id, "APPROVED")}><Check size={14} /> Approve</button>
                    <button className="btn-secondary !px-3 !py-1.5" disabled={reviewing !== null} onClick={() => reviewRegularization(request.id, "REJECTED")}><X size={14} /> Reject</button>
                  </div>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card title={hydrated ? `Late adjustments — ${month}` : "Late adjustments"}>
        {lateMessage && <p role="status" className="text-sm text-emerald-700">{lateMessage}</p>}
        {!lateRequests.length && <p className="text-sm text-slate-500">No requests. Select a completed late punch below to request an adjustment.</p>}
        {lateRequests.map(r => <div key={r.id} className="flex flex-wrap items-center gap-3 border-b py-3 text-sm">
          <div className="min-w-0 flex-1"><b>{r.attendance.employee.employeeCode} · {r.attendance.employee.firstName} {r.attendance.employee.lastName}</b>
            <p>{fmtDate(r.date)} · {r.attendance.shiftType?.name} {r.attendance.shiftType?.startTime} · In {fmtTime(r.attendance.checkInAt,tz)} · {r.attendance.lateMinutes}m late</p>
            <p className="break-words text-slate-500">{r.reason}</p></div>
          <span>{r.approvedMinutes} / {r.requestedMinutes}m approved</span><Badge tone={statusTone(r.status)}>{r.status}</Badge>
          {r.canReview && r.status === "PENDING" && <button className="btn-secondary" onClick={()=>setAdjust({id:r.id,max:r.requestedMinutes,review:true})}>Review</button>}
        </div>)}
      </Card>
      {adjust && <Modal open title={adjust.review ? "Review late adjustment" : "Request late adjustment"} onClose={()=>setAdjust(null)}>
        <form className="space-y-4" onSubmit={e=>{e.preventDefault();void saveAdjustment(new FormData(e.currentTarget));}}>
          <label className="block text-sm">{adjust.review ? "Approved minutes (0 to reject)" : "Requested minutes"}
            <input className="input" name="duration" type="number" min={adjust.review ? 0 : 1} max={adjust.max} required defaultValue={adjust.max}/></label>
          <label className="block text-sm">{adjust.review ? "Internal review note" : "Reason"}<textarea className="input" name="reason" minLength={3} maxLength={500} required/></label>
          {error && <p role="alert" className="text-red-600">{error}</p>}
          <button disabled={!!reviewing} className="btn-primary">{adjust.review ? "Save decision" : "Send request"}</button>
        </form></Modal>}
      {/* Records */}
      <Card title={hydrated ? `Records — ${month}` : "Records"}>
        {(suspendedDays.length > 0 || suspendedEmployees.length > 0) && (
          <div role="note" className="mb-3 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {suspendedDays.length > 0 && <p><b>Suspended</b> (disciplinary) on {dayRanges(suspendedDays)}.</p>}
            {suspendedEmployees.length > 0 && <>
              <p className="font-semibold">Suspended this month (disciplinary)</p>
              <ul className="mt-0.5 space-y-0.5">
                {suspendedEmployees.map((e) => <li key={e.employeeId}>{e.employeeCode} {e.name}: {dayRanges(e.days)}</li>)}
              </ul>
            </>}
            <p className="mt-1 text-amber-700">Payroll handles these days under the company&apos;s suspension policy: normally no wages for the day, with a subsistence allowance instead.</p>
          </div>
        )}
        {loading ? (
          <Spinner />
        ) : records.length === 0 ? (
          <EmptyState title="No attendance records for this month" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead className="border-b border-slate-100">
                <tr>
                  {isApprover && <th className="th">Employee</th>}
                  <th className="th">Date</th>
                  <th className="th">Shift</th>
                  <th className="th">In</th>
                  <th className="th">Out</th>
                  <th className="th">Status</th>
                  <th className="th">Worked</th>
                  <th className="th">OT</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {records.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50/60">
                    {isApprover && <td className="td font-medium">{r.employee?.firstName} {r.employee?.lastName}</td>}
                    <td className="td">{fmtDate(r.date)}</td>
                    <td className="td">{r.shiftType?.name ?? "—"}</td>
                    <td className="td">
                      {fmtTime(r.checkInAt, tz)}
                      {r.adjustedMinutes > 0 && <span className="block text-xs text-emerald-700">{r.adjustedMinutes}m excused · {r.remainingLate}m remaining</span>}
                      {r.own && r.remainingLate > 0 && r.checkOutAt && !offDay(r.status) && !lateRequests.some(l=>l.date===r.date && l.status==="PENDING") && <button className="block text-xs text-brand-700 underline" onClick={()=>setAdjust({id:r.id,max:r.remainingLate,review:false})}>Request adjustment</button>}
                      {r.lateMinutes > 0 && !r.adjustedMinutes && !offDay(r.status) && (
                        <span className={`ml-1 text-xs ${r.status === "PRESENT" ? "text-slate-400" : "text-red-500"}`} title={r.status === "PRESENT" ? "Within the grace period" : "Late arrival"}>+{r.lateMinutes}m</span>
                      )}
                    </td>
                    <td className="td">{fmtTime(r.checkOutAt, tz)}</td>
                    <td className="td">
                      <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                      {r.isRegularized && <span className="ml-1 text-[10px] text-slate-400">(reg.)</span>}
                      {r.suspended && <span className="ml-1"><Badge tone="amber">Suspended</Badge></span>}
                    </td>
                    <td className="td">{r.workedMinutes ? fmtMinutes(r.workedMinutes) : "—"}</td>
                    <td className="td">{r.otMinutes ? <span className="font-medium text-emerald-700">{fmtMinutes(r.otMinutes)}</span> : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Regularize modal */}
      <Modal open={regOpen} onClose={() => setRegOpen(false)} title="Regularize attendance">
        <div className="space-y-3">
          <Field label="Shift start date">
            <input type="date" className="input" max={today} value={regForm.date} onChange={(e) => setRegForm({ ...regForm, date: e.target.value })} />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Check-in time">
              <input type="time" className="input" value={regForm.checkIn} onChange={(e) => setRegForm({ ...regForm, checkIn: e.target.value })} />
            </Field>
            <Field label="Check-out time">
              <input type="time" className="input" value={regForm.checkOut} onChange={(e) => setRegForm({ ...regForm, checkOut: e.target.value })} />
            </Field>
          </div>
          <Field label="Reason" hint="Missed punch, biometric issue, field duty...">
            <textarea className="input" rows={3} value={regForm.reason} onChange={(e) => setRegForm({ ...regForm, reason: e.target.value })} />
          </Field>
          {regMsg && <p className="text-xs text-red-600">{regMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setRegOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={submitRegularization} disabled={regForm.reason.length < 3}>Submit request</button>
          </div>
        </div>
      </Modal>

      {self ? (
        <>
          {/* Late-arrival extra-time request, then self-service face enrolment. */}
          <HourExtensionPanel self />
          <FaceEnrolment />
        </>
      ) : (
        <HourExtensionPanel />
      )}
    </div>
  );
}
