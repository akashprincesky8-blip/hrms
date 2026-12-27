"use client";

import { useCallback, useState } from "react";
import { CalendarPlus, ExternalLink, FileSignature, LayoutGrid, List, Plus, Search } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/utils";
import { ErrorNote, MODE_LABEL, RESULT_LABEL, RESULT_TONE, STAGE_TONE, fmtDateTime, useLoad } from "./shared";

interface Application {
  id: string; candidateName: string; email: string; phone: string | null; source: string | null; stage: string; stageLabel: string;
  rating: number | null; notes: string | null; appliedAt: string; noticeDays: number | null; resumeUrl: string | null; resumeDocumentId?: string | null; canUploadResume?: boolean; rejectReason: string | null;
  currentCtc: number | null; expectedCtc: number | null; opening: { id: string; title: string; isOpen: boolean };
  interviews: { id: string; round: number; result: string; scheduledAt: string; rating: number | null }[];
  liveOffer: { id: string; status: string } | null; nextStages: string[]; canOffer: boolean;
}
interface ApplicationsView { applications: Application[]; stages: { value: string; label: string }[]; viewer: { canManage: boolean; showPay: boolean } }
interface InterviewRow { id: string; round: number; mode: string; scheduledAt: string; interviewer: string | null; interviewerUserId: string | null; rating: number | null; feedback: string | null; result: string; canFeedback: boolean }
interface Detail { application: Application; interviews: InterviewRow[]; offers: { id: string; status: string; statusLabel: string; joiningDate: string; expiresOn: string; declineReason: string | null }[] }
interface OpeningOption { id: string; title: string; isOpen: boolean }

const STAGE_LABEL: Record<string, string> = { APPLIED: "Applied", SCREENING: "Screening", INTERVIEW: "Interview", OFFER: "Offer", HIRED: "Hired", REJECTED: "Rejected" };
const BOARD = ["APPLIED", "SCREENING", "INTERVIEW", "OFFER", "HIRED", "REJECTED"];
const fetchApps = (url: string) => api<ApplicationsView>(url);
const fetchOpenings = (url: string) => api<{ openings: OpeningOption[] }>(url);
const emptyCandidate = () => ({ candidateName: "", email: "", phone: "", source: "", currentCtc: "", expectedCtc: "", noticeDays: "", resumeUrl: "", notes: "" });

export function CandidatesTab({ openingId, setOpeningId, onMakeOffer }: { openingId: string; setOpeningId: (id: string) => void; onMakeOffer: (applicationId: string) => void }) {
  const [layout, setLayout] = useState<"board" | "list">("board");
  const [q, setQ] = useState("");
  const qs = new URLSearchParams();
  if (openingId) qs.set("openingId", openingId);
  if (q.trim()) qs.set("q", q.trim());
  const { data, error, loading, reload } = useLoad(`/api/recruitment/applications?${qs}`, fetchApps);
  const openings = useLoad("/api/recruitment/openings?state=all", fetchOpenings);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(emptyCandidate);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const canManage = !!data?.viewer.canManage;
  const showPay = !!data?.viewer.showPay;
  const openOpenings = openings.data?.openings.filter((o) => o.isOpen) ?? [];

  async function add() {
    setBusy(true);
    setFormError(null);
    try {
      const n = (value: string) => (value.trim() ? Number(value) : null);
      await post("/api/recruitment/applications", {
        openingId, candidateName: form.candidateName.trim(), email: form.email.trim(), phone: form.phone.trim() || null, source: form.source.trim() || null,
        currentCtc: n(form.currentCtc), expectedCtc: n(form.expectedCtc), noticeDays: n(form.noticeDays), resumeUrl: form.resumeUrl.trim() || null, notes: form.notes.trim() || null,
      });
      toast.success("Candidate added");
      setAdding(false);
      await reload();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Could not add the candidate");
    }
    setBusy(false);
  }

  const rows = data?.applications ?? [];
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Opening">
            <select className="input" value={openingId} onChange={(e) => setOpeningId(e.target.value)}>
              <option value="">All openings</option>
              {openings.data?.openings.map((o) => <option key={o.id} value={o.id}>{o.title}{o.isOpen ? "" : " (closed)"}</option>)}
            </select>
          </Field>
          <Field label="Search">
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input className="input pl-8" value={q} placeholder="Name, email or phone" onChange={(e) => setQ(e.target.value)} />
            </div>
          </Field>
        </div>
        <div className="flex gap-2">
          <div className="flex rounded-lg bg-slate-100 p-0.5" role="radiogroup" aria-label="Layout">
            <button type="button" role="radio" aria-checked={layout === "board"} aria-label="Board" onClick={() => setLayout("board")} className={layout === "board" ? "rounded-md bg-white px-2 py-1 shadow-sm" : "px-2 py-1 text-slate-500"}><LayoutGrid size={15} /></button>
            <button type="button" role="radio" aria-checked={layout === "list"} aria-label="List" onClick={() => setLayout("list")} className={layout === "list" ? "rounded-md bg-white px-2 py-1 shadow-sm" : "px-2 py-1 text-slate-500"}><List size={15} /></button>
          </div>
          {canManage && (
            <button className="btn-primary" disabled={!openOpenings.length} title={openOpenings.length ? undefined : "Create an opening first"}
              onClick={() => { if (!openingId || !openOpenings.some((o) => o.id === openingId)) setOpeningId(openOpenings[0]?.id ?? ""); setForm(emptyCandidate()); setFormError(null); setAdding(true); }}>
              <Plus size={15} /> Add candidate
            </button>
          )}
        </div>
      </div>
      <ErrorNote message={error} />
      {loading && !data && <Spinner />}
      {data && rows.length === 0 && <Card><EmptyState title="No candidates yet" hint={canManage ? "Add candidates to an open opening" : undefined} /></Card>}
      {data && rows.length > 0 && layout === "board" && (
        <div className="grid gap-3 overflow-x-auto md:grid-cols-3 xl:grid-cols-6">
          {BOARD.map((stage) => {
            const items = rows.filter((r) => r.stage === stage);
            return (
              <div key={stage} className="min-w-[180px] rounded-xl bg-slate-50 p-2">
                <p className="mb-2 flex items-center justify-between px-1 text-xs font-semibold text-slate-600">{STAGE_LABEL[stage]} <span className="text-slate-400">{items.length}</span></p>
                <div className="space-y-2">
                  {items.map((row) => (
                    <button key={row.id} type="button" onClick={() => setOpenId(row.id)} className="block w-full rounded-lg border border-slate-200 bg-white p-2 text-left text-xs shadow-sm hover:border-brand-300">
                      <p className="font-medium text-slate-800">{row.candidateName}</p>
                      <p className="text-slate-500">{row.opening.title}</p>
                      {row.interviews.length > 0 && <p className="mt-1 text-slate-500">{row.interviews.length} round{row.interviews.length === 1 ? "" : "s"} · last {RESULT_LABEL[row.interviews[row.interviews.length - 1].result]}</p>}
                      {row.liveOffer && <p className="mt-1 text-sky-700">Offer: {row.liveOffer.status.toLowerCase()}</p>}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {data && rows.length > 0 && layout === "list" && (
        <Card title="Candidates">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr><th className="py-2 pr-3">Candidate</th><th className="py-2 pr-3">Opening</th><th className="py-2 pr-3">Stage</th>{showPay && <th className="py-2 pr-3">CTC now / expected</th>}<th className="py-2 pr-3">Applied</th><th className="py-2" /></tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.id}>
                    <td className="py-2 pr-3"><p className="font-medium text-slate-800">{row.candidateName}</p><p className="text-xs text-slate-500">{row.email}{row.phone ? ` · ${row.phone}` : ""}</p></td>
                    <td className="py-2 pr-3 text-xs">{row.opening.title}</td>
                    <td className="py-2 pr-3"><Badge tone={STAGE_TONE[row.stage] ?? "slate"}>{row.stageLabel}</Badge></td>
                    {showPay && <td className="py-2 pr-3 text-xs whitespace-nowrap">{row.currentCtc != null ? fmtMoney(row.currentCtc) : "—"} / {row.expectedCtc != null ? fmtMoney(row.expectedCtc) : "—"}</td>}
                    <td className="py-2 pr-3 text-xs">{fmtDate(row.appliedAt)}</td>
                    <td className="py-2 text-right"><button className="btn-secondary" onClick={() => setOpenId(row.id)}>Open</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Modal wide open={adding} onClose={() => !busy && setAdding(false)} title="Add a candidate">
        <div className="space-y-3 text-sm text-slate-600">
          <Field label="Opening">
            <select className="input" value={openingId} onChange={(e) => setOpeningId(e.target.value)}>
              {openOpenings.map((o) => <option key={o.id} value={o.id}>{o.title}</option>)}
            </select>
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Full name"><input className="input" value={form.candidateName} maxLength={120} onChange={(e) => setForm({ ...form, candidateName: e.target.value })} /></Field>
            <Field label="Email"><input className="input" type="email" value={form.email} maxLength={200} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
            <Field label="Phone"><input className="input" value={form.phone} maxLength={30} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></Field>
            <Field label="Source" hint="Referral, job portal, walk-in, consultant..."><input className="input" value={form.source} maxLength={80} onChange={(e) => setForm({ ...form, source: e.target.value })} /></Field>
            <Field label="Current CTC per year (optional)"><input className="input" type="number" min={0} value={form.currentCtc} onChange={(e) => setForm({ ...form, currentCtc: e.target.value })} /></Field>
            <Field label="Expected CTC per year (optional)"><input className="input" type="number" min={0} value={form.expectedCtc} onChange={(e) => setForm({ ...form, expectedCtc: e.target.value })} /></Field>
            <Field label="Notice period days (optional)"><input className="input" type="number" min={0} max={365} value={form.noticeDays} onChange={(e) => setForm({ ...form, noticeDays: e.target.value })} /></Field>
            <Field label="Resume link (optional)" hint="https:// link to the resume"><input className="input" value={form.resumeUrl} maxLength={500} onChange={(e) => setForm({ ...form, resumeUrl: e.target.value })} /></Field>
          </div>
          <Field label="Notes (optional)"><textarea className="input min-h-[60px]" value={form.notes} maxLength={2000} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></Field>
          <ErrorNote message={formError} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setAdding(false)} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={add} disabled={busy || !openingId || form.candidateName.trim().length < 2 || !form.email.includes("@")}>{busy ? "Saving..." : "Add candidate"}</button>
          </div>
        </div>
      </Modal>

      {openId && <CandidateDetail id={openId} onClose={() => setOpenId(null)} onChanged={reload} onMakeOffer={(id) => { setOpenId(null); onMakeOffer(id); }} />}
    </div>
  );
}

function CandidateDetail({ id, onClose, onChanged, onMakeOffer }: { id: string; onClose: () => void; onChanged: () => Promise<void>; onMakeOffer: (id: string) => void }) {
  const fetchDetail = useCallback((url: string) => api<Detail>(url), []);
  const { data, error, reload } = useLoad(`/api/recruitment/applications/${encodeURIComponent(id)}`, fetchDetail);
  const [rejecting, setRejecting] = useState(false);
  const [reason, setReason] = useState("");
  const [scheduling, setScheduling] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const app = data?.application;
  const [uploading, setUploading] = useState(false);

  /** Upload a resume file to the encrypted documents store, linked to this candidate. */
  async function uploadResume(file: File | undefined) {
    if (!file) return;
    setUploading(true);
    setActionError(null);
    try {
      const body = new FormData();
      body.set("ownerKind", "CANDIDATE");
      body.set("jobApplicationId", id);
      body.set("category", "Resume");
      body.set("type", "OTHER");
      body.set("file", file);
      const res = await fetch("/api/documents", { method: "POST", body });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? "Upload failed");
      toast.success("Resume uploaded");
      await reload();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Upload failed");
    }
    setUploading(false);
  }

  async function move(stage: string, why?: string) {
    setBusy(true);
    setActionError(null);
    try {
      await post(`/api/recruitment/applications/${encodeURIComponent(id)}`, { action: "move", stage, reason: why ?? null });
      toast.success(stage === "REJECTED" ? "Candidate rejected" : `Moved to ${STAGE_LABEL[stage]}`);
      setRejecting(false);
      await Promise.all([reload(), onChanged()]);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not move the candidate");
    }
    setBusy(false);
  }

  return (
    <>
    <Modal wide open onClose={() => !busy && !scheduling && onClose()} title={app ? app.candidateName : "Candidate"}>
      <div className="space-y-4 text-sm text-slate-600">
        <ErrorNote message={error} />
        {!data && !error && <Spinner />}
        {app && (
          <>
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <p>{app.email}{app.phone ? ` · ${app.phone}` : ""}</p>
                <p className="text-xs text-slate-500">{app.opening.title} · applied {fmtDate(app.appliedAt)}{app.source ? ` · ${app.source}` : ""}{app.noticeDays != null ? ` · notice ${app.noticeDays} days` : ""}</p>
                {(app.currentCtc != null || app.expectedCtc != null) && <p className="text-xs text-slate-500">CTC now {app.currentCtc != null ? fmtMoney(app.currentCtc) : "—"} · expected {app.expectedCtc != null ? fmtMoney(app.expectedCtc) : "—"}</p>}
                {app.resumeUrl && <a href={app.resumeUrl} target="_blank" rel="noopener noreferrer nofollow" className="inline-flex items-center gap-1 text-xs font-medium text-brand-700 hover:underline">Resume <ExternalLink size={12} /></a>}
                {app.resumeDocumentId && <a href={`/api/documents?id=${encodeURIComponent(app.resumeDocumentId)}`} download className="ml-2 inline-flex items-center gap-1 text-xs font-medium text-brand-700 hover:underline">Uploaded resume</a>}
                {app.canUploadResume && (
                  <label className="mt-1 block text-xs text-slate-500">
                    {app.resumeDocumentId ? "Replace resume file" : "Upload resume file"} (PDF, JPEG or PNG, up to 3 MB)
                    <input type="file" aria-label="Resume file" className="mt-1 block text-xs" accept="application/pdf,image/jpeg,image/png" disabled={uploading} onChange={(e) => { void uploadResume(e.target.files?.[0]); e.target.value = ""; }} />
                  </label>
                )}
                {app.notes && <p className="mt-1 whitespace-pre-wrap text-xs text-slate-500">{app.notes}</p>}
                {app.rejectReason && <p className="mt-1 text-xs text-red-700">Rejected: {app.rejectReason}</p>}
              </div>
              <Badge tone={STAGE_TONE[app.stage] ?? "slate"}>{app.stageLabel}</Badge>
            </div>

            {(app.nextStages.length > 0 || app.canOffer) && (
              <div className="flex flex-wrap gap-1">
                {app.nextStages.filter((s) => s !== "REJECTED").map((stage) => <button key={stage} className="btn-secondary" disabled={busy} onClick={() => move(stage)}>Move to {STAGE_LABEL[stage]}</button>)}
                {["APPLIED", "SCREENING", "INTERVIEW"].includes(app.stage) && app.nextStages.length > 0 && <button className="btn-secondary" onClick={() => { setActionError(null); setScheduling(true); }}><CalendarPlus size={14} /> Schedule interview</button>}
                {app.canOffer && <button className="btn-secondary" onClick={() => {
                  // An offer before the interview result is recorded is allowed, but should be deliberate.
                  const pending = data.interviews.filter((row) => row.result === "PENDING").map((row) => row.round);
                  if (pending.length && !window.confirm(`Interview round ${pending.join(", ")} has no result yet. Make the offer anyway? Rounds still pending are cancelled when the candidate is hired.`)) return;
                  onMakeOffer(app.id);
                }}><FileSignature size={14} /> Make offer</button>}
                {app.nextStages.includes("REJECTED") && <button className="btn-danger" disabled={busy} onClick={() => { setReason(""); setActionError(null); setRejecting(true); }}>Reject</button>}
              </div>
            )}
            {app.liveOffer && <p className="rounded-lg bg-sky-50 px-3 py-2 text-xs text-sky-800">This candidate has a live offer ({app.liveOffer.status.toLowerCase()}); manage it in the Offers tab.</p>}
            {rejecting && (
              <div className="space-y-2 rounded-lg border border-red-100 bg-red-50/40 p-3">
                <Field label="Reason for rejecting (at least 5 characters)"><textarea className="input min-h-[60px]" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></Field>
                <div className="flex justify-end gap-2">
                  <button className="btn-secondary" onClick={() => setRejecting(false)} disabled={busy}>Back</button>
                  <button className="btn-danger" onClick={() => move("REJECTED", reason.trim())} disabled={busy || reason.trim().length < 5}>Reject candidate</button>
                </div>
              </div>
            )}
            <ErrorNote message={actionError} />

            <div>
              <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Interviews</h3>
              {data.interviews.length === 0 ? <p className="text-xs text-slate-400">No interviews yet</p> : (
                <div className="space-y-2">
                  {data.interviews.map((row) => <InterviewCard key={row.id} row={row} onSaved={async () => { await Promise.all([reload(), onChanged()]); }} />)}
                </div>
              )}
            </div>

            {data.offers.length > 0 && (
              <div>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Offers</h3>
                <ul className="space-y-1 text-xs">
                  {data.offers.map((o) => <li key={o.id}>{o.statusLabel} · joining {fmtDate(o.joiningDate)} · expires {fmtDate(o.expiresOn)}{o.declineReason ? ` · ${o.declineReason}` : ""}</li>)}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
    {scheduling && app && <ScheduleInterview applicationId={app.id} onClose={() => setScheduling(false)} onSaved={async () => { setScheduling(false); await Promise.all([reload(), onChanged()]); }} />}
    </>
  );
}

export function InterviewCard({ row, onSaved, heading }: { row: InterviewRow; onSaved: () => Promise<void>; heading?: string }) {
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState({ result: row.result, rating: row.rating ? String(row.rating) : "", feedback: row.feedback ?? "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await patch("/api/recruitment/interviews", { id: row.id, result: form.result, rating: form.rating ? Number(form.rating) : null, feedback: form.feedback.trim() || null });
      toast.success("Feedback saved");
      setEditing(false);
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save the feedback");
    }
    setBusy(false);
  }
  return (
    <div className="rounded-lg border border-slate-200 p-2 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-slate-700">{heading ? `${heading} · ` : ""}Round {row.round} · {MODE_LABEL[row.mode] ?? row.mode} · {fmtDateTime(row.scheduledAt)}{row.interviewer ? ` · ${row.interviewer}` : ""}</p>
        <div className="flex items-center gap-2">
          {row.rating != null && <span className="text-slate-500">{row.rating}/5</span>}
          <Badge tone={RESULT_TONE[row.result] ?? "slate"}>{RESULT_LABEL[row.result] ?? row.result}</Badge>
          {row.canFeedback && !editing && <button className="text-xs font-medium text-brand-700 hover:underline" onClick={() => setEditing(true)}>{row.result === "PENDING" ? "Record feedback" : "Edit"}</button>}
        </div>
      </div>
      {row.feedback && !editing && <p className="mt-1 whitespace-pre-wrap text-slate-600">{row.feedback}</p>}
      {editing && (
        <div className="mt-2 space-y-2">
          <div className="grid gap-2 sm:grid-cols-2">
            <Field label="Result">
              <select className="input" value={form.result} onChange={(e) => setForm({ ...form, result: e.target.value })}>
                {Object.entries(RESULT_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="Rating (1-5)">
              <select className="input" value={form.rating} onChange={(e) => setForm({ ...form, rating: e.target.value })}>
                <option value="">—</option>
                {[1, 2, 3, 4, 5].map((n) => <option key={n} value={n}>{n}</option>)}
              </select>
            </Field>
          </div>
          <Field label="Feedback"><textarea className="input min-h-[60px]" value={form.feedback} maxLength={4000} onChange={(e) => setForm({ ...form, feedback: e.target.value })} /></Field>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setEditing(false)} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={save} disabled={busy}>{busy ? "Saving..." : "Save"}</button>
          </div>
        </div>
      )}
    </div>
  );
}

function ScheduleInterview({ applicationId, onClose, onSaved }: { applicationId: string; onClose: () => void; onSaved: () => Promise<void> }) {
  const fetchInterviewers = useCallback((url: string) => api<{ interviewers: { id: string; name: string; role: string }[] }>(url), []);
  const { data } = useLoad("/api/recruitment/interviews?upcoming=1", fetchInterviewers);
  const [form, setForm] = useState({ scheduledAt: "", mode: "IN_PERSON", interviewerUserId: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save() {
    setBusy(true);
    setError(null);
    try {
      await post("/api/recruitment/interviews", { applicationId, scheduledAt: new Date(form.scheduledAt).toISOString(), mode: form.mode, interviewerUserId: form.interviewerUserId || null });
      toast.success("Interview scheduled");
      await onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not schedule the interview");
    }
    setBusy(false);
  }
  return (
    <Modal open onClose={() => !busy && onClose()} title="Schedule an interview">
      <div className="space-y-3 text-sm text-slate-600">
        <Field label="Date and time"><input className="input" type="datetime-local" value={form.scheduledAt} onChange={(e) => setForm({ ...form, scheduledAt: e.target.value })} /></Field>
        <Field label="Mode">
          <select className="input" value={form.mode} onChange={(e) => setForm({ ...form, mode: e.target.value })}>
            {Object.entries(MODE_LABEL).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
        <Field label="Interviewer" hint="They are notified and can record feedback">
          <select className="input" value={form.interviewerUserId} onChange={(e) => setForm({ ...form, interviewerUserId: e.target.value })}>
            <option value="">HR panel (no single interviewer)</option>
            {data?.interviewers.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role.toLowerCase()})</option>)}
          </select>
        </Field>
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
          <button className="btn-primary" onClick={save} disabled={busy || !form.scheduledAt}>{busy ? "Saving..." : "Schedule"}</button>
        </div>
      </div>
    </Modal>
  );
}
