"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { LogOut, UserX, AlertTriangle, ExternalLink, Search } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtDate, todayISO } from "@/lib/utils";
import { lifecycleTone, type Tone } from "./tone";

interface Row {
  id: string; type: string; typeLabel: string; stage: string; reason?: string; requestedOn: string; noticeDays: number;
  noticeStart: string | null; expectedLastDay: string | null; actualLastDay: string | null; noticeWaivedDays: number; absentSince: string | null;
  lifecycle: string; noticeShortfallDays: number; noticesRecorded: number; noticeDaysPending: boolean; approvalRequestId: string | null;
  approval: { id: string; status: string; module: string } | null; settlement: { id: string; status: string } | null;
  employee: { id: string; employeeCode: string; firstName: string; lastName: string; status: string; dateOfJoining: string;
    department: { name: string } | null; designation: { title: string } | null; location: { id: string; name: string } | null };
}
interface Viewer { role: string; employeeId: string | null; hr: boolean; admin: boolean; canResign: boolean; myOpen: { id: string; type: string; stage: string } | null; myNoticePeriodDays: number | null }
interface ListData { separations: Row[]; locations: { id: string; name: string }[]; viewer: Viewer }
interface Step { step: string; on: string; at: string; byName: string | null; ref?: string; note?: string; lastDay?: string; requestedLastDay?: string; noticeDays?: number; noticeWaivedDays?: number }
interface Detail { separation: Row; timeline: Step[]; approvals: { id: string; module: string; status: string; createdAt: string; actions: { decision: string; comment: string | null; createdAt: string; by: string | null }[] }[]; settlement: { id: string; status: string } | null }

const TABS = [["open", "Open"], ["notice", "Notice"], ["absconding", "Absconding"], ["done", "Relieved / closed"]] as const;
const HR_TYPES = [["TERMINATION", "Termination"], ["RETIREMENT", "Retirement"], ["END_OF_CONTRACT", "End of contract"], ["MUTUAL", "Mutual separation"], ["DEATH", "Death"]] as const;
const NOTICE_STEPS = [["FIRST_NOTICE", "First notice"], ["SECOND_NOTICE", "Second notice"], ["FINAL_NOTICE", "Final / show-cause notice"]] as const;
const STEP_LABELS: Record<string, string> = {
  REQUESTED: "Resignation submitted", INITIATED: "Separation initiated by HR", OPENED: "Absconding case opened", APPROVED: "Approved",
  REJECTED: "Rejected", CANCELLED: "Approval cancelled", WITHDRAWN: "Withdrawn", NOTICE_TERMS: "Notice terms updated", RELIEVED: "Relieved",
  CLOSED: "Closed (settlement paid)", DECLARED: "Absconding declaration sent for approval", DECLARATION_REJECTED: "Declaration rejected",
  DECLARATION_CANCELLED: "Declaration cancelled", FIRST_NOTICE: "First notice sent", SECOND_NOTICE: "Second notice sent", FINAL_NOTICE: "Final / show-cause notice sent",
};

const stageTone = (stage: string): Tone => (stage === "NOTICE" ? "amber" : stage === "REQUESTED" ? "brand" : stage === "WITHDRAWN" ? "slate" : "blue");
const name = (e: Row["employee"]) => `${e.firstName} ${e.lastName}`;

export default function SeparationsPage() {
  const [tab, setTab] = useState<(typeof TABS)[number][0]>("open");
  const [locationId, setLocationId] = useState("");
  const [type, setType] = useState("");
  const [q, setQ] = useState("");
  const [data, setData] = useState<ListData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"resign" | "initiate" | "absconding" | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ tab });
    if (locationId) params.set("locationId", locationId);
    if (type) params.set("type", type);
    if (q.trim()) params.set("q", q.trim());
    try {
      setData(await api<ListData>(`/api/separations?${params}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [tab, locationId, type, q]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);

  // Deep link: /separations?id=...
  useEffect(() => { const id = new URLSearchParams(window.location.search).get("id"); if (id) setOpenId(id); }, []);

  function onTabKey(e: KeyboardEvent, index: number) {
    const last = TABS.length - 1;
    const next = e.key === "ArrowRight" ? (index === last ? 0 : index + 1) : e.key === "ArrowLeft" ? (index === 0 ? last : index - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next === null) return;
    e.preventDefault();
    setTab(TABS[next][0]);
    tabRefs.current[next]?.focus();
  }

  const done = async (text: string) => { setDialog(null); setMessage(text); await load(); };
  const viewer = data?.viewer;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Separations</h1>
          <p className="text-sm text-slate-500">Resignations, notice periods, exits and absconding cases</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {viewer?.canResign && <button className="btn-secondary" onClick={() => setDialog("resign")}><LogOut size={15} /> Submit resignation</button>}
          {viewer?.hr && <button className="btn-secondary" onClick={() => setDialog("absconding")}><AlertTriangle size={15} /> Absconding case</button>}
          {viewer?.hr && <button className="btn-primary" onClick={() => setDialog("initiate")}><UserX size={15} /> Start separation</button>}
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}
      {viewer?.myOpen && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span>Your separation is open ({viewer.myOpen.stage === "NOTICE" ? "serving notice" : "awaiting approval"}).</span>
          <button className="btn-secondary !py-1" onClick={() => setOpenId(viewer.myOpen!.id)}>View my case</button>
        </div>
      )}

      <div role="tablist" aria-label="Separation stages" className="flex flex-wrap gap-1 border-b border-slate-200">
        {TABS.map(([value, label], index) => (
          <button key={value} ref={(el) => { tabRefs.current[index] = el; }} role="tab" id={`tab-${value}`} aria-selected={tab === value} aria-controls="separation-panel"
            tabIndex={tab === value ? 0 : -1} onKeyDown={(e) => onTabKey(e, index)} onClick={() => setTab(value)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === value ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {label}
          </button>
        ))}
      </div>

      {viewer?.hr && (
        <div className="flex flex-wrap gap-2">
          <div className="relative min-w-[200px] flex-1">
            <Search size={15} className="absolute left-3 top-2.5 text-slate-400" aria-hidden />
            <input aria-label="Search employee" placeholder="Search name or code..." className="input pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <select aria-label="Plant" className="input w-44" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
            <option value="">All plants</option>
            {data?.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
          <select aria-label="Type" className="input w-44" value={type} onChange={(e) => setType(e.target.value)}>
            <option value="">All types</option>
            {[["RESIGNATION", "Resignation"], ["ABSCONDING", "Absconding"], ...HR_TYPES].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
          </select>
        </div>
      )}

      <div id="separation-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        <Card>
          {!data ? <Spinner /> : data.separations.length === 0 ? <EmptyState title="No separations here" /> : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[760px]">
                <thead className="border-b border-slate-100">
                  <tr><th className="th">Employee</th><th className="th">Type</th><th className="th">Stage</th><th className="th">Dates</th><th className="th">Notice</th><th className="th"></th></tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {data.separations.map((s) => (
                    <tr key={s.id} className="hover:bg-slate-50/60">
                      <td className="td">
                        <p className="font-medium">{name(s.employee)}</p>
                        <p className="text-[11px] text-slate-500">{s.employee.employeeCode} · {s.employee.designation?.title ?? "—"} · {s.employee.location?.name ?? "No plant"}</p>
                      </td>
                      <td className="td">{s.typeLabel}</td>
                      <td className="td space-x-1"><Badge tone={stageTone(s.stage)}>{s.stage}</Badge><Badge tone={lifecycleTone(s.lifecycle)}>{s.lifecycle}</Badge></td>
                      <td className="td text-xs text-slate-600">
                        {s.absentSince ? <p>Absent since {fmtDate(s.absentSince)}</p> : <p>Requested {fmtDate(s.requestedOn)}</p>}
                        {s.expectedLastDay && <p>Expected last day {fmtDate(s.expectedLastDay)}</p>}
                        {s.actualLastDay && <p>Last day {fmtDate(s.actualLastDay)}</p>}
                      </td>
                      <td className="td text-xs text-slate-600">
                        {s.noticeDaysPending ? <Badge tone="amber">Notice days needed</Badge> : <p>{s.noticeDays} days{s.noticeWaivedDays ? ` · ${s.noticeWaivedDays} waived` : ""}</p>}
                        {s.actualLastDay && s.noticeShortfallDays > 0 && <p className="text-red-700">{s.noticeShortfallDays} days short</p>}
                        {s.type === "ABSCONDING" && <p>{s.noticesRecorded} notice(s) sent</p>}
                      </td>
                      <td className="td text-right"><button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setOpenId(s.id)} aria-label={`Open case of ${name(s.employee)}`}>Open</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      </div>

      {dialog === "resign" && viewer && <ResignDialog noticeDays={viewer.myNoticePeriodDays} onClose={() => setDialog(null)} onDone={() => done("Resignation submitted for approval")} />}
      {dialog === "initiate" && <InitiateDialog onClose={() => setDialog(null)} onDone={() => done("Separation sent for approval")} />}
      {dialog === "absconding" && <AbscondingDialog onClose={() => setDialog(null)} onDone={() => done("Absconding case opened. Record notices before declaring.")} />}
      {openId && viewer && <CaseDialog id={openId} viewer={viewer} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}

function useSubmit(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await fn(); onDone(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }
  return { busy, error, run, errorView: error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null };
}

function ResignDialog({ noticeDays, onClose, onDone }: { noticeDays: number | null; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const [lastDay, setLastDay] = useState("");
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title="Submit resignation">
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">{noticeDays != null ? `Your notice period is ${noticeDays} days from today, unless HR waives part of it.` : "HR will confirm your notice period."} You can withdraw until you are relieved.</p>
        <Field label="Reason"><textarea className="input min-h-[90px]" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} /></Field>
        <Field label="Preferred last working day (optional)" hint="HR may agree to an earlier day by waiving notice"><input type="date" className="input" min={todayISO()} value={lastDay} onChange={(e) => setLastDay(e.target.value)} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-danger" disabled={busy || !reason.trim()} onClick={() => run(() => post("/api/separations", { action: "resign", reason, ...(lastDay ? { requestedLastDay: lastDay } : {}) }))}>Submit resignation</button>
        </div>
      </div>
    </Modal>
  );
}

/** Employees the action's permission covers for me (scope + plants), so the list matches what the API accepts. */
function EmployeePicker({ value, onChange, permission }: { value: string; onChange: (id: string) => void; permission: "separations.initiate" | "separations.absconding" }) {
  const [options, setOptions] = useState<{ id: string; employeeCode: string; firstName: string; lastName: string }[]>([]);
  useEffect(() => { api<{ employees: typeof options }>(`/api/employees?view=options&for=${permission}`).then((r) => setOptions(r.employees)).catch(() => setOptions([])); }, [permission]);
  return (
    <Field label="Employee">
      <select className="input" value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Select…</option>
        {options.map((o) => <option key={o.id} value={o.id}>{o.firstName} {o.lastName} · {o.employeeCode}</option>)}
      </select>
    </Field>
  );
}

const toDays = (value: string) => (value === "" ? undefined : Number(value));

function InitiateDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({ employeeId: "", type: "TERMINATION", reason: "", noticeDays: "", noticeStart: "" });
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title="Start a separation">
      <div className="space-y-3 text-sm">
        <EmployeePicker permission="separations.initiate" value={form.employeeId} onChange={(employeeId) => setForm({ ...form, employeeId })} />
        <Field label="Type">
          <select className="input" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>{HR_TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        </Field>
        <Field label="Reason"><textarea className="input min-h-[80px]" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} maxLength={1000} /></Field>
        {form.type !== "DEATH" && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Notice days" hint="Leave blank to use the employee's notice period; required if none is recorded"><input type="number" min={0} max={365} className="input" value={form.noticeDays} onChange={(e) => setForm({ ...form, noticeDays: e.target.value })} /></Field>
            <Field label="Notice starts (optional)" hint="Default: today"><input type="date" className="input" value={form.noticeStart} onChange={(e) => setForm({ ...form, noticeStart: e.target.value })} /></Field>
          </div>
        )}
        <p className="text-xs text-slate-500">This goes to approval first. The employee stays active until relieved.</p>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !form.employeeId || !form.reason.trim()} onClick={() => run(() => post("/api/separations", {
            action: "initiate", employeeId: form.employeeId, type: form.type, reason: form.reason,
            ...(toDays(form.noticeDays) !== undefined ? { noticeDays: toDays(form.noticeDays) } : {}), ...(form.noticeStart ? { noticeStart: form.noticeStart } : {}),
          }))}>Send for approval</button>
        </div>
      </div>
    </Modal>
  );
}

function AbscondingDialog({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({ employeeId: "", absentSince: "", reason: "", noticeDays: "" });
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title="Open an absconding case">
      <div className="space-y-3 text-sm">
        <p className="rounded-lg bg-amber-50 p-2 text-xs text-amber-900">Nobody is marked absconding automatically. Send at least two notices (first and second) before declaring; the declaration needs approval.</p>
        <EmployeePicker permission="separations.absconding" value={form.employeeId} onChange={(employeeId) => setForm({ ...form, employeeId })} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Absent since"><input type="date" className="input" max={todayISO()} value={form.absentSince} onChange={(e) => setForm({ ...form, absentSince: e.target.value })} /></Field>
          <Field label="Notice days" hint="Blank: the employee's notice period"><input type="number" min={0} max={365} className="input" value={form.noticeDays} onChange={(e) => setForm({ ...form, noticeDays: e.target.value })} /></Field>
        </div>
        <Field label="Details"><textarea className="input min-h-[70px]" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} maxLength={1000} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !form.employeeId || !form.absentSince || !form.reason.trim()} onClick={() => run(() => post("/api/separations", {
            action: "absconding", employeeId: form.employeeId, absentSince: form.absentSince, reason: form.reason,
            ...(toDays(form.noticeDays) !== undefined ? { noticeDays: toDays(form.noticeDays) } : {}),
          }))}>Open case</button>
        </div>
      </div>
    </Modal>
  );
}

function CaseDialog({ id, viewer, onClose, onChanged }: { id: string; viewer: Viewer; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [lastDay, setLastDay] = useState(todayISO());
  const [waived, setWaived] = useState("");
  const [terms, setTerms] = useState({ noticeDays: "", noticeWaivedDays: "" });
  const [notice, setNotice] = useState({ step: "FIRST_NOTICE", on: todayISO(), ref: "" });
  const [declareDay, setDeclareDay] = useState("");
  const [withdrawReason, setWithdrawReason] = useState("");

  const reload = useCallback(async () => {
    try { setDetail(await api<Detail>(`/api/separations/${id}`)); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [id]);
  useEffect(() => { void reload(); }, [reload]);

  async function act(body: Record<string, unknown>) {
    setBusy(true); setError(null);
    try { await patch(`/api/separations/${id}`, body); await reload(); onChanged(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }

  const s = detail?.separation;
  const own = !!s && s.employee.id === viewer.employeeId;
  const open = !!s && ["REQUESTED", "NOTICE"].includes(s.stage);
  const hrHere = viewer.hr && !own;
  const pendingApproval = !!detail?.approvals.some((a) => a.status === "PENDING");
  const recorded = useMemo(() => new Set(detail?.timeline.map((t) => t.step)), [detail]);
  const nextNotice = NOTICE_STEPS.find(([step]) => !recorded.has(step));

  return (
    <Modal open onClose={onClose} title={s ? `${s.typeLabel} — ${name(s.employee)}` : "Separation"} wide>
      {!detail || !s ? (error ? <p role="alert" className="text-sm text-red-600">{error}</p> : <Spinner />) : (
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={stageTone(s.stage)}>{s.stage}</Badge><Badge tone={lifecycleTone(s.lifecycle)}>{s.lifecycle}</Badge>
            <span className="text-slate-500">{s.employee.employeeCode} · {s.employee.department?.name ?? "—"} · {s.employee.location?.name ?? "No plant"}</span>
          </div>
          <div className="grid gap-x-6 gap-y-1 sm:grid-cols-2">
            {s.reason && <p className="sm:col-span-2 text-slate-600">Reason: <b className="text-slate-800">{s.reason}</b></p>}
            {s.absentSince && <p className="text-slate-500">Absent since: <b className="text-slate-700">{fmtDate(s.absentSince)}</b></p>}
            <p className="text-slate-500">Notice: <b className="text-slate-700">{s.noticeDaysPending ? "to be entered by HR" : `${s.noticeDays} days`}{s.noticeWaivedDays ? `, ${s.noticeWaivedDays} waived` : ""}</b></p>
            {s.noticeStart && <p className="text-slate-500">Notice from: <b className="text-slate-700">{fmtDate(s.noticeStart)}</b></p>}
            {s.expectedLastDay && <p className="text-slate-500">Expected last day: <b className="text-slate-700">{fmtDate(s.expectedLastDay)}</b></p>}
            {s.actualLastDay && <p className="text-slate-500">Actual last day: <b className="text-slate-700">{fmtDate(s.actualLastDay)}</b></p>}
            {s.actualLastDay && <p className="text-slate-500">Notice shortfall: <b className={s.noticeShortfallDays ? "text-red-700" : "text-slate-700"}>{s.noticeShortfallDays} days</b></p>}
          </div>
          <div className="flex flex-wrap gap-2">
            {detail.approvals.map((a) => <a key={a.id} className="btn-secondary !py-1" href={`/approvals?id=${encodeURIComponent(a.id)}`}><ExternalLink size={13} /> {a.module === "ABSCONDING" ? "Absconding" : "Separation"} approval · {a.status}</a>)}
            {viewer.hr && ["RELIEVED", "CLOSED"].includes(s.stage) && <a className="btn-secondary !py-1" href="/settlements"><ExternalLink size={13} /> {detail.settlement ? `Settlement · ${detail.settlement.status}` : "Prepare full & final"}</a>}
          </div>

          <section aria-label="Timeline">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Timeline</p>
            <ol className="space-y-2 border-l border-slate-200 pl-4">
              {detail.timeline.map((t, i) => (
                <li key={i} className="relative">
                  <span className="absolute -left-[21px] top-1.5 h-2.5 w-2.5 rounded-full bg-brand-500" aria-hidden />
                  <p className="font-medium text-slate-700">{STEP_LABELS[t.step] ?? t.step} <span className="font-normal text-slate-500">· {fmtDate(t.on)}{t.byName ? ` · ${t.byName}` : ""}</span></p>
                  {(t.ref || t.note || t.lastDay || t.requestedLastDay || t.noticeDays != null) && (
                    <p className="text-xs text-slate-500">
                      {[t.ref && `Ref ${t.ref}`, t.lastDay && `Last day ${fmtDate(t.lastDay)}`, t.requestedLastDay && `Asked for ${fmtDate(t.requestedLastDay)}`,
                        t.noticeDays != null && `${t.noticeDays} notice days`, t.noticeWaivedDays && `${t.noticeWaivedDays} waived`, t.note].filter(Boolean).join(" · ")}
                    </p>
                  )}
                </li>
              ))}
            </ol>
          </section>

          {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
          <fieldset disabled={busy} className="space-y-3">
            {hrHere && open && (
              <div className="rounded-lg border border-slate-100 bg-slate-50 p-3">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Notice terms</p>
                <div className="flex flex-wrap items-end gap-2">
                  <Field label="Notice days"><input type="number" min={0} max={365} className="input w-28" placeholder={String(s.noticeDays)} value={terms.noticeDays} onChange={(e) => setTerms({ ...terms, noticeDays: e.target.value })} /></Field>
                  <Field label="Waived days"><input type="number" min={0} max={365} className="input w-28" placeholder={String(s.noticeWaivedDays)} value={terms.noticeWaivedDays} onChange={(e) => setTerms({ ...terms, noticeWaivedDays: e.target.value })} /></Field>
                  <button className="btn-secondary" disabled={terms.noticeDays === "" && terms.noticeWaivedDays === ""} onClick={() => act({ action: "terms",
                    ...(terms.noticeDays !== "" ? { noticeDays: Number(terms.noticeDays) } : {}), ...(terms.noticeWaivedDays !== "" ? { noticeWaivedDays: Number(terms.noticeWaivedDays) } : {}) })}>Save terms</button>
                </div>
              </div>
            )}

            {hrHere && s.type === "ABSCONDING" && s.stage === "REQUESTED" && !pendingApproval && (
              <div className="rounded-lg border border-amber-100 bg-amber-50/60 p-3">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-amber-700">Notices to the employee</p>
                {nextNotice ? (
                  <div className="flex flex-wrap items-end gap-2">
                    <Field label="Notice"><select className="input" value={notice.step} onChange={(e) => setNotice({ ...notice, step: e.target.value })}>{NOTICE_STEPS.filter(([st]) => !recorded.has(st)).map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>
                    <Field label="Sent on"><input type="date" className="input" max={todayISO()} value={notice.on} onChange={(e) => setNotice({ ...notice, on: e.target.value })} /></Field>
                    <Field label="Reference (letter / courier no.)"><input className="input" value={notice.ref} maxLength={200} onChange={(e) => setNotice({ ...notice, ref: e.target.value })} /></Field>
                    <button className="btn-secondary" disabled={!notice.ref.trim()} onClick={() => act({ action: "notice", step: recorded.has(notice.step) ? nextNotice[0] : notice.step, on: notice.on, ref: notice.ref })}>Record notice</button>
                  </div>
                ) : <p className="text-xs text-slate-600">All three notices are recorded.</p>}
                <div className="mt-3 flex flex-wrap items-end gap-2">
                  <Field label="Last working day (default: day before absence)"><input type="date" className="input" max={todayISO()} value={declareDay} onChange={(e) => setDeclareDay(e.target.value)} /></Field>
                  <button className="btn-danger" disabled={s.noticesRecorded < 2} title={s.noticesRecorded < 2 ? "Record at least two notices first" : undefined}
                    onClick={() => act({ action: "declare", ...(declareDay ? { lastDay: declareDay } : {}) })}>Declare absconding (needs approval)</button>
                </div>
              </div>
            )}

            {hrHere && s.stage === "NOTICE" && s.type !== "ABSCONDING" && (
              <div className="rounded-lg border border-slate-100 p-3">
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">Relieve</p>
                <p className="mb-2 text-xs text-slate-500">Exits the employee on this day: status EXITED, login switched off. Not a future date.</p>
                <div className="flex flex-wrap items-end gap-2">
                  <Field label="Actual last working day"><input type="date" className="input" min={s.employee.dateOfJoining.slice(0, 10)} max={todayISO()} value={lastDay} onChange={(e) => setLastDay(e.target.value)} /></Field>
                  <Field label="Waived days"><input type="number" min={0} max={s.noticeDays} className="input w-28" placeholder={String(s.noticeWaivedDays)} value={waived} onChange={(e) => setWaived(e.target.value)} /></Field>
                  <button className="btn-danger" disabled={!lastDay} onClick={() => { if (window.confirm(`Relieve ${name(s.employee)} with last working day ${lastDay}?`)) void act({ action: "relieve", actualLastDay: lastDay, ...(waived !== "" ? { noticeWaivedDays: Number(waived) } : {}) }); }}>Relieve</button>
                </div>
              </div>
            )}

            {open && (hrHere || (own && s.type === "RESIGNATION")) && (
              <div className="flex flex-wrap items-end gap-2">
                <Field label={s.type === "ABSCONDING" ? "Reason (e.g. worker reported back)" : "Reason for withdrawal"}><input className="input min-w-[260px]" value={withdrawReason} maxLength={1000} onChange={(e) => setWithdrawReason(e.target.value)} /></Field>
                <button className="btn-secondary" disabled={!withdrawReason.trim()} onClick={() => act({ action: "withdraw", reason: withdrawReason })}>Withdraw</button>
              </div>
            )}
          </fieldset>
        </div>
      )}
    </Modal>
  );
}
