"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ExternalLink, RefreshCcw, Search, UserPlus } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtDate, fmtInstantDate, todayISO } from "@/lib/utils";
import { CERT_LABELS, certTone, Notice, personName, seats, STATUS_LABELS, statusTone, Table, useSubmit, type Assignment, type Program, type TrainingSession, type Viewer } from "./shared";

const FILTERS = [["", "All"], ["NOMINATED", "Awaiting approval"], ["ASSIGNED", "Assigned"], ["FAILED", "Failed"], ["ABSENT", "Absent"], ["COMPLETED", "Completed"], ["REJECTED", "Rejected"], ["CANCELLED", "Cancelled"]] as const;

export function AssignmentsTab({ viewer }: { viewer: Viewer }) {
  const [status, setStatus] = useState("");
  const [programId, setProgramId] = useState("");
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<Assignment[] | null>(null);
  const [programs, setPrograms] = useState<Program[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"assign" | null>(null);
  const [acting, setActing] = useState<{ row: Assignment; kind: "result" | "schedule" | "cancel" } | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (programId) params.set("programId", programId);
    if (q.trim()) params.set("q", q.trim());
    try { setRows((await api<{ assignments: Assignment[] }>(`/api/training/assignments?${params}`)).assignments); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [status, programId, q]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);
  useEffect(() => { api<{ programs: Program[] }>("/api/training/programs").then((r) => setPrograms(r.programs)).catch(() => setPrograms([])); }, []);

  const done = async (text: string) => { setDialog(null); setActing(null); setMessage(text); await load(); };
  async function quick(fn: () => Promise<unknown>, text: string) {
    setError(null);
    try { await fn(); await done(text); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); }
  }

  return (
    <div className="space-y-3">
      <Notice error={error} message={message} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <div className="relative min-w-[200px]">
            <Search size={15} className="absolute left-3 top-2.5 text-slate-400" aria-hidden />
            <input aria-label="Search employee" placeholder="Search name or code..." className="input pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
          </div>
          <select aria-label="Status" className="input w-44" value={status} onChange={(e) => setStatus(e.target.value)}>{FILTERS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
          <select aria-label="Programme" className="input w-52" value={programId} onChange={(e) => setProgramId(e.target.value)}>
            <option value="">All programmes</option>
            {programs.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
        </div>
        <div className="flex flex-wrap gap-2">
          {viewer.canManage && <button className="btn-secondary" title={`Re-open trainings whose certificate expires within ${viewer.leadDays} days or has expired`}
            onClick={() => quick(async () => { const r = await post<{ reopened: number }>("/api/training/retrain", programId ? { programId } : {}); setMessage(`${r.reopened} training(s) re-opened for retraining`); }, "Retraining re-opened")}><RefreshCcw size={15} /> Open due retraining</button>}
          {(viewer.canManage || viewer.canNominate) && <button className="btn-primary" onClick={() => setDialog("assign")}><UserPlus size={15} /> {viewer.canManage ? "Assign / nominate" : "Nominate"}</button>}
        </div>
      </div>
      <Card>
        {!rows ? <Spinner /> : rows.length === 0 ? <EmptyState title="No assignments here" /> : (
          <Table head={["Employee", "Programme", "Status", "Session / due", "Certificate", ""]} minWidth={860}>
            {rows.map((a) => {
              const open = ["ASSIGNED", "FAILED", "ABSENT"].includes(a.status);
              return (
                <tr key={a.id} className="hover:bg-slate-50/60">
                  <td className="td"><p className="font-medium">{personName(a.employee)}</p><p className="text-[11px] text-slate-500">{a.employee.employeeCode} · {a.employee.department?.name ?? "—"} · {a.employee.location?.name ?? "No plant"}</p></td>
                  <td className="td">{a.program.title} {a.program.isMandatory && <Badge tone="amber">Mandatory</Badge>}</td>
                  <td className="td space-x-1"><Badge tone={statusTone(a.status)}>{STATUS_LABELS[a.status] ?? a.status}</Badge>{a.retrainDue && <Badge tone="amber">Retrain due</Badge>}{a.score != null && <span className="text-xs text-slate-500">{a.score}</span>}</td>
                  <td className="td text-xs text-slate-600">
                    <p>{a.session ? `${fmtInstantDate(a.session.startsAt)}${a.session.venue ? ` · ${a.session.venue}` : ""}` : "No session"}</p>
                    {a.dueDate && <p>Due {fmtDate(a.dueDate)}</p>}
                  </td>
                  <td className="td text-xs">{a.certificate ? <><Badge tone={certTone(a.certificate.state)}>{CERT_LABELS[a.certificate.state] ?? a.certificate.state}</Badge><p className="mt-0.5 text-slate-500">{a.certificate.expiresOn ? `until ${fmtDate(a.certificate.expiresOn)}` : "no expiry"}</p></> : "—"}</td>
                  <td className="td text-right">
                    <div className="flex flex-wrap justify-end gap-1">
                      {a.status === "NOMINATED" && a.approvalRequestId && <a className="btn-secondary !px-2.5 !py-1.5" href={`/approvals?id=${encodeURIComponent(a.approvalRequestId)}`}><ExternalLink size={13} /> Approval</a>}
                      {viewer.canManage && a.employeeId !== viewer.employeeId && open && <>
                        <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setActing({ row: a, kind: "schedule" })}>Book</button>
                        <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setActing({ row: a, kind: "result" })}>Result</button>
                        <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setActing({ row: a, kind: "cancel" })}>Cancel</button>
                      </>}
                      {viewer.canManage && a.retrainDue && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => quick(() => patch(`/api/training/assignments/${a.id}`, { action: "retrain" }), `Re-opened ${a.program.title} for ${personName(a.employee)}`)}>Retrain</button>}
                    </div>
                  </td>
                </tr>
              );
            })}
          </Table>
        )}
      </Card>
      {dialog === "assign" && <AssignDialog programs={programs.filter((p) => p.isActive)} canManage={viewer.canManage} onClose={() => setDialog(null)} onDone={(text) => done(text)} />}
      {acting?.kind === "schedule" && <ScheduleDialog row={acting.row} onClose={() => setActing(null)} onDone={() => done("Session booked")} />}
      {acting?.kind === "result" && <ResultDialog row={acting.row} onClose={() => setActing(null)} onDone={() => done("Result recorded")} />}
      {acting?.kind === "cancel" && <CancelDialog row={acting.row} onClose={() => setActing(null)} onDone={() => done("Assignment cancelled")} />}
    </div>
  );
}

function useProgramSessions(programId: string) {
  const [sessions, setSessions] = useState<TrainingSession[]>([]);
  useEffect(() => {
    if (!programId) { setSessions([]); return; }
    api<{ sessions: TrainingSession[] }>(`/api/training/sessions?programId=${encodeURIComponent(programId)}&status=SCHEDULED&from=${todayISO()}`).then((r) => setSessions(r.sessions)).catch(() => setSessions([]));
  }, [programId]);
  return sessions;
}

function AssignDialog({ programs, canManage, onClose, onDone }: { programs: Program[]; canManage: boolean; onClose: () => void; onDone: (text: string) => void }) {
  const [people, setPeople] = useState<{ id: string; employeeCode: string; firstName: string; lastName: string; mode: "ASSIGN" | "NOMINATE" }[]>([]);
  const [programId, setProgramId] = useState("");
  const [sessionId, setSessionId] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [result, setResult] = useState<string | null>(null);
  const sessions = useProgramSessions(programId);
  const { busy, run, errorView } = useSubmit(() => onDone(result ?? "Saved"));
  useEffect(() => { api<{ people: typeof people }>("/api/training/people").then((r) => setPeople(r.people)).catch(() => setPeople([])); }, []);
  const shown = useMemo(() => people.filter((p) => `${p.firstName} ${p.lastName} ${p.employeeCode}`.toLowerCase().includes(filter.toLowerCase())), [people, filter]);
  const toggle = (id: string) => { const next = new Set(picked); if (next.has(id)) next.delete(id); else next.add(id); setPicked(next); };

  return (
    <Modal open onClose={onClose} title={canManage ? "Assign or nominate" : "Nominate for training"} wide>
      <div className="space-y-3 text-sm">
        <p className="text-xs text-slate-500">{canManage ? "Employees you manage are assigned directly. Others in your team are nominated and go to approval." : "Nominations go to approval before the training is assigned."}</p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Programme">
            <select className="input" value={programId} onChange={(e) => { setProgramId(e.target.value); setSessionId(""); }}>
              <option value="">Select…</option>
              {programs.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
            </select>
          </Field>
          <Field label="Session (optional)">
            <select className="input" value={sessionId} onChange={(e) => setSessionId(e.target.value)} disabled={!programId}>
              <option value="">Book later</option>
              {sessions.map((s) => <option key={s.id} value={s.id} disabled={!s.seatsLeft}>{fmtInstantDate(s.startsAt)} · {s.location?.name ?? "All plants"} · {seats(s.seatsLeft ?? 0)}</option>)}
            </select>
          </Field>
          <Field label="Complete by (optional)"><input type="date" className="input" min={todayISO()} value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></Field>
        </div>
        <Field label={`Employees (${picked.size} selected)`}>
          <input className="input mb-2" placeholder="Filter…" aria-label="Filter employees" value={filter} onChange={(e) => setFilter(e.target.value)} />
          <div className="max-h-64 overflow-y-auto rounded-lg border border-slate-100">
            {shown.length === 0 ? <p className="p-3 text-xs text-slate-500">Nobody to show</p> : shown.map((p) => (
              <label key={p.id} className="flex items-center justify-between gap-2 border-b border-slate-50 px-3 py-1.5 last:border-0">
                <span className="flex items-center gap-2"><input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} /> {p.firstName} {p.lastName} <span className="text-xs text-slate-500">{p.employeeCode}</span></span>
                <Badge tone={p.mode === "ASSIGN" ? "brand" : "amber"}>{p.mode === "ASSIGN" ? "Assign" : "Nominate"}</Badge>
              </label>
            ))}
          </div>
        </Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !programId || picked.size === 0} onClick={() => run(async () => {
            const r = await post<{ assigned: number; nominated: number; failed: number; results: { ok: boolean; error?: string }[] }>("/api/training/assignments", {
              programId, employeeIds: [...picked], sessionId: sessionId || null, dueDate: dueDate || null,
            });
            const firstError = r.results.find((x) => !x.ok)?.error;
            setResult(`${r.assigned} assigned, ${r.nominated} nominated${r.failed ? `, ${r.failed} skipped (${firstError})` : ""}`);
          })}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

function ScheduleDialog({ row, onClose, onDone }: { row: Assignment; onClose: () => void; onDone: () => void }) {
  const sessions = useProgramSessions(row.programId);
  const [sessionId, setSessionId] = useState(row.sessionId ?? "");
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title={`Book ${personName(row.employee)} — ${row.program.title}`}>
      <div className="space-y-3 text-sm">
        <Field label="Session">
          <select className="input" value={sessionId} onChange={(e) => setSessionId(e.target.value)}>
            <option value="">No session</option>
            {sessions.map((s) => <option key={s.id} value={s.id} disabled={!s.seatsLeft && s.id !== row.sessionId}>{fmtInstantDate(s.startsAt)} · {s.location?.name ?? "All plants"} · {seats(s.seatsLeft ?? 0)}</option>)}
          </select>
        </Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy} onClick={() => run(() => patch(`/api/training/assignments/${row.id}`, { action: "schedule", sessionId: sessionId || null }))}>Save</button>
        </div>
      </div>
    </Modal>
  );
}

function ResultDialog({ row, onClose, onDone }: { row: Assignment; onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({ attended: true, result: "PASSED", score: "", certifiedOn: todayISO(), certificateNo: "", documentId: "", skillLevel: "" });
  const { busy, run, errorView } = useSubmit(onDone);
  const set = (v: Partial<typeof form>) => setForm({ ...form, ...v });
  return (
    <Modal open onClose={onClose} title={`Result — ${personName(row.employee)}, ${row.program.title}`}>
      <div className="space-y-3 text-sm">
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.attended} onChange={(e) => set({ attended: e.target.checked })} /> Attended</label>
        {form.attended && (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Result">
              <select className="input" value={form.result} onChange={(e) => set({ result: e.target.value })}>
                <option value="PASSED">Passed</option><option value="FAILED">Failed</option><option value="">Not assessed yet</option>
              </select>
            </Field>
            <Field label="Score (optional)"><input type="number" min={0} step="0.01" className="input" value={form.score} onChange={(e) => set({ score: e.target.value })} /></Field>
            {form.result === "PASSED" && <>
              <Field label="Certified on" hint={row.program.validityMonths ? `Valid for ${row.program.validityMonths} months` : "Does not expire"}><input type="date" className="input" max={todayISO()} value={form.certifiedOn} onChange={(e) => set({ certifiedOn: e.target.value })} /></Field>
              <Field label="Certificate no." hint="Blank: generated"><input className="input" value={form.certificateNo} maxLength={80} onChange={(e) => set({ certificateNo: e.target.value })} /></Field>
              <Field label="Skill level (optional)" hint="Only for programmes with a skill; default: the skill's target"><input type="number" min={1} max={5} className="input" value={form.skillLevel} onChange={(e) => set({ skillLevel: e.target.value })} /></Field>
              <Field label="Uploaded certificate (document id, optional)" hint="Upload it under Documents as type Certificate first"><input className="input" value={form.documentId} maxLength={64} onChange={(e) => set({ documentId: e.target.value })} /></Field>
            </>}
          </div>
        )}
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy} onClick={() => run(() => patch(`/api/training/assignments/${row.id}`, {
            action: "result", attended: form.attended, result: form.attended && form.result ? form.result : null,
            score: form.attended && form.score !== "" ? Number(form.score) : null,
            ...(form.attended && form.result === "PASSED" ? {
              certifiedOn: form.certifiedOn, certificateNo: form.certificateNo.trim() || null, documentId: form.documentId.trim() || null,
              skillLevel: form.skillLevel ? Number(form.skillLevel) : null,
            } : {}),
          }))}>Save result</button>
        </div>
      </div>
    </Modal>
  );
}

function CancelDialog({ row, onClose, onDone }: { row: Assignment; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title={`Cancel ${row.program.title} for ${personName(row.employee)}`}>
      <div className="space-y-3 text-sm">
        <Field label="Reason"><input className="input" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Back</button>
          <button className="btn-danger" disabled={busy || reason.trim().length < 2} onClick={() => run(() => patch(`/api/training/assignments/${row.id}`, { action: "cancel", reason }))}>Cancel assignment</button>
        </div>
      </div>
    </Modal>
  );
}
