"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Gavel, Plus, Search, Trash2 } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtDate, todayISO } from "@/lib/utils";
import { statusTone } from "./tone";
import PayPolicyButton from "./pay-policy";

interface CaseRow {
  id: string; caseNo: string; category: string; incidentDate: string; status: string; statusLabel: string; access: "FULL" | "SUBJECT" | "RAISER";
  severity?: string; action: string | null; actionLabel: string | null; proposedAction?: string | null; replyBy?: string | null; appealBy?: string | null;
  employee: { id: string; employeeCode: string; name: string; designation: string | null; plant: string | null };
}
interface ListData {
  cases: CaseRow[]; statuses: { value: string; label: string }[];
  viewer: { employeeId: string | null; canView: boolean; canRaise: boolean; canManage: boolean };
}

const ACCESS_HINT: Record<CaseRow["access"], string> = { FULL: "", SUBJECT: "Your case", RAISER: "Raised by you" };

export default function DisciplinaryPage() {
  const [status, setStatus] = useState("");
  const [q, setQ] = useState("");
  const [data, setData] = useState<ListData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [raising, setRaising] = useState(false);

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (q.trim()) params.set("q", q.trim());
    try {
      setData(await api<ListData>(`/api/disciplinary?${params}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [status, q]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);

  const viewer = data?.viewer;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Disciplinary</h1>
          <p className="text-sm text-slate-500">Cases, show-cause notices, decisions and appeals</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {/* Fines and suspension pay: shown to ADMIN and HR only (it checks the role itself). */}
          {viewer?.canManage && <PayPolicyButton />}
          {viewer?.canRaise && <button className="btn-primary" onClick={() => setRaising(true)}><Plus size={15} /> Raise a case</button>}
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}

      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search size={15} className="absolute left-3 top-2.5 text-slate-400" aria-hidden />
          <input aria-label="Search case or employee" placeholder="Search case no., name or code..." className="input pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        <select aria-label="Status" className="input w-48" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">All statuses</option>
          {data?.statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
      </div>

      <Card>
        {!data ? <Spinner /> : data.cases.length === 0 ? <EmptyState title="No cases" hint={viewer?.canView ? undefined : "Only cases you raised, or letters issued to you, appear here."} /> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px]">
              <thead className="border-b border-slate-100">
                <tr><th className="th">Case</th><th className="th">Employee</th><th className="th">Status</th><th className="th">Dates</th><th className="th">Action</th><th className="th"></th></tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.cases.map((c) => (
                  <tr key={c.id} className="hover:bg-slate-50/60">
                    <td className="td">
                      <p className="font-medium">{c.caseNo}</p>
                      <p className="text-[11px] text-slate-500">{c.category}{c.severity ? ` · ${c.severity}` : ""}</p>
                      {ACCESS_HINT[c.access] && <p className="text-[11px] text-brand-700">{ACCESS_HINT[c.access]}</p>}
                    </td>
                    <td className="td">
                      <p className="font-medium">{c.employee.name}</p>
                      <p className="text-[11px] text-slate-500">{c.employee.employeeCode} · {c.employee.designation ?? "-"} · {c.employee.plant ?? "No plant"}</p>
                    </td>
                    <td className="td"><Badge tone={statusTone(c.status)}>{c.statusLabel}</Badge></td>
                    <td className="td text-xs text-slate-600">
                      <p>Incident {fmtDate(c.incidentDate)}</p>
                      {c.replyBy && ["SHOW_CAUSE", "ENQUIRY"].includes(c.status) && <p>Reply by {fmtDate(c.replyBy)}</p>}
                      {c.appealBy && c.status === "DECIDED" && <p>Appeal by {fmtDate(c.appealBy)}</p>}
                    </td>
                    <td className="td text-xs">{c.actionLabel ?? (c.proposedAction ? <span className="text-amber-700">Proposed: {c.proposedAction.replace(/_/g, " ").toLowerCase()}</span> : "-")}</td>
                    <td className="td text-right"><Link className="btn-secondary !px-2.5 !py-1.5" href={`/disciplinary/${c.id}`} aria-label={`Open case ${c.caseNo}`}>Open</Link></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {raising && <RaiseDialog onClose={() => setRaising(false)} onDone={async (caseNo) => { setRaising(false); setMessage(`Case ${caseNo} raised. HR has been informed.`); await load(); }} />}
    </div>
  );
}

interface Candidate { id: string; employeeCode: string; name: string; designation: string | null; plant: string | null }
interface Witness { name: string; statement: string }

function RaiseDialog({ onClose, onDone }: { onClose: () => void; onDone: (caseNo: string) => void }) {
  const [q, setQ] = useState("");
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [employeeId, setEmployeeId] = useState("");
  const [category, setCategory] = useState("");
  const [severity, setSeverity] = useState("MINOR");
  const [incidentDate, setIncidentDate] = useState(todayISO());
  const [description, setDescription] = useState("");
  const [witnesses, setWitnesses] = useState<Witness[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const t = setTimeout(() => {
      api<{ employees: Candidate[] }>(`/api/disciplinary/employees?q=${encodeURIComponent(q.trim())}`).then((d) => setCandidates(d.employees)).catch(() => setCandidates([]));
    }, 200);
    return () => clearTimeout(t);
  }, [q]);

  async function submit() {
    setBusy(true); setError(null);
    try {
      const res = await post<{ case: { caseNo: string } }>("/api/disciplinary", {
        employeeId, category, severity, incidentDate, description,
        witnesses: witnesses.filter((w) => w.name.trim()).map((w) => ({ name: w.name, statement: w.statement || undefined })),
      });
      onDone(res.case.caseNo);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={onClose} title="Raise a disciplinary case" wide>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">The case is visible to HR only. The employee is told nothing until HR issues a show-cause notice.</p>
        <Field label="Find employee">
          <input className="input" placeholder="Name or code" value={q} onChange={(e) => setQ(e.target.value)} />
        </Field>
        <Field label="Employee">
          <select className="input" value={employeeId} onChange={(e) => setEmployeeId(e.target.value)}>
            <option value="">Choose...</option>
            {candidates.map((c) => <option key={c.id} value={c.id}>{c.name} ({c.employeeCode}){c.plant ? ` - ${c.plant}` : ""}</option>)}
          </select>
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Category"><input className="input" value={category} onChange={(e) => setCategory(e.target.value)} maxLength={120} placeholder="e.g. Absence without leave" /></Field>
          <Field label="Severity">
            <select className="input" value={severity} onChange={(e) => setSeverity(e.target.value)}>
              <option value="MINOR">Minor</option><option value="MAJOR">Major</option><option value="GROSS">Gross</option>
            </select>
          </Field>
          <Field label="Incident date"><input type="date" className="input" max={todayISO()} value={incidentDate} onChange={(e) => setIncidentDate(e.target.value)} /></Field>
        </div>
        <Field label="What happened" hint="Internal: not shown to the employee. The show-cause notice states the allegation put to them.">
          <textarea className="input min-h-[100px]" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={4000} />
        </Field>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-600">Witnesses (internal)</span>
            <button type="button" className="btn-secondary !py-1" onClick={() => setWitnesses([...witnesses, { name: "", statement: "" }])} disabled={witnesses.length >= 20}><Plus size={13} /> Add</button>
          </div>
          {witnesses.map((w, i) => (
            <div key={i} className="flex flex-wrap gap-2">
              <input aria-label={`Witness ${i + 1} name`} className="input w-48" placeholder="Name" value={w.name} onChange={(e) => setWitnesses(witnesses.map((x, j) => (j === i ? { ...x, name: e.target.value } : x)))} />
              <input aria-label={`Witness ${i + 1} statement`} className="input min-w-[200px] flex-1" placeholder="Statement (optional)" value={w.statement} onChange={(e) => setWitnesses(witnesses.map((x, j) => (j === i ? { ...x, statement: e.target.value } : x)))} />
              <button type="button" className="btn-secondary !px-2" aria-label={`Remove witness ${i + 1}`} onClick={() => setWitnesses(witnesses.filter((_, j) => j !== i))}><Trash2 size={13} /></button>
            </div>
          ))}
        </div>
        {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !employeeId || !category.trim() || !description.trim()} onClick={submit}><Gavel size={14} /> Raise case</button>
        </div>
      </div>
    </Modal>
  );
}
