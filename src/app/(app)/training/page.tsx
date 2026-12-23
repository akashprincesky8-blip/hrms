"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { GraduationCap } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner } from "@/components/ui";
import { fmtDate, fmtInstantDate } from "@/lib/utils";
import { CERT_LABELS, certTone, Notice, STATUS_LABELS, statusTone, Table, type Assignment, type Certificate, type Viewer } from "./shared";
import { ProgrammesTab } from "./programmes";
import { SessionsTab } from "./sessions";
import { AssignmentsTab } from "./assignments";
import { ComplianceTab } from "./compliance";
import { SkillsTab } from "./skills";

const ALL_TABS = [
  ["mine", "My training"], ["assignments", "Assignments & nominations"], ["sessions", "Sessions"], ["programmes", "Programmes"],
  ["compliance", "Mandatory compliance"], ["skills", "Skill matrix"], ["certificates", "Certificates"],
] as const;
type TabKey = (typeof ALL_TABS)[number][0];

export default function TrainingPage() {
  const [viewer, setViewer] = useState<Viewer | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>("mine");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    api<{ viewer: Viewer }>("/api/training/assignments?view=mine").then((r) => setViewer(r.viewer)).catch((e) => setError(e instanceof Error ? e.message : "Failed to load"));
    const wanted = new URLSearchParams(window.location.search).get("tab");
    if (wanted && ALL_TABS.some(([k]) => k === wanted)) setTab(wanted as TabKey);
  }, []);

  const wide = !!viewer && (viewer.canManage || viewer.scope !== "OWN");
  const tabs = ALL_TABS.filter(([key]) => (key === "assignments" || key === "compliance" || key === "certificates" ? wide || viewer?.canNominate : true));
  const select = (key: TabKey) => {
    setTab(key);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", key);
    window.history.replaceState(null, "", url);
  };
  function onTabKey(e: KeyboardEvent, index: number) {
    const last = tabs.length - 1;
    const next = e.key === "ArrowRight" ? (index === last ? 0 : index + 1) : e.key === "ArrowLeft" ? (index === 0 ? last : index - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next === null) return;
    e.preventDefault();
    select(tabs[next][0]);
    tabRefs.current[next]?.focus();
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Training</h1>
          <p className="text-sm text-slate-500">Programmes, sessions, nominations, certificates and the skill matrix</p>
        </div>
      </div>
      <Notice error={error} />
      {!viewer ? (error ? null : <Spinner />) : (
        <>
          <div role="tablist" aria-label="Training sections" className="flex flex-wrap gap-1 border-b border-slate-200">
            {tabs.map(([value, label], index) => (
              <button key={value} ref={(el) => { tabRefs.current[index] = el; }} role="tab" id={`tab-${value}`} aria-selected={tab === value} aria-controls="training-panel"
                tabIndex={tab === value ? 0 : -1} onKeyDown={(e) => onTabKey(e, index)} onClick={() => select(value)}
                className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === value ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
                {label}
              </button>
            ))}
          </div>
          <div id="training-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
            {tab === "mine" && <MineTab />}
            {tab === "assignments" && <AssignmentsTab viewer={viewer} />}
            {tab === "sessions" && <SessionsTab />}
            {tab === "programmes" && <ProgrammesTab />}
            {tab === "compliance" && <ComplianceTab />}
            {tab === "skills" && <SkillsTab />}
            {tab === "certificates" && <CertificatesTab mine={false} />}
          </div>
        </>
      )}
    </div>
  );
}

function MineTab() {
  const [rows, setRows] = useState<Assignment[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ assignments: Assignment[] }>("/api/training/assignments?view=mine").then((r) => setRows(r.assignments)).catch((e) => setError(e instanceof Error ? e.message : "Failed to load"));
  }, []);
  const open = rows?.filter((a) => ["NOMINATED", "ASSIGNED", "FAILED", "ABSENT"].includes(a.status) || a.retrainDue) ?? [];
  return (
    <div className="space-y-4">
      <Notice error={error} />
      <Card title="To do" subtitle="Trainings assigned to you, and refreshers coming due">
        {!rows ? <Spinner /> : open.length === 0 ? <EmptyState title="Nothing pending" hint="New assignments appear here" /> : (
          <ul className="divide-y divide-slate-100">
            {open.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
                <div className="flex items-center gap-3">
                  <GraduationCap size={18} className="text-brand-600" aria-hidden />
                  <div>
                    <p className="text-sm font-medium text-slate-800">{a.program.title} {a.program.isMandatory && <Badge tone="amber">Mandatory</Badge>}</p>
                    <p className="text-xs text-slate-500">
                      {a.session ? `Session ${fmtInstantDate(a.session.startsAt)}${a.session.venue ? ` · ${a.session.venue}` : ""}` : "No session booked yet"}
                      {a.dueDate ? ` · complete by ${fmtDate(a.dueDate)}` : ""}
                    </p>
                  </div>
                </div>
                <Badge tone={a.retrainDue ? "amber" : statusTone(a.status)}>{a.retrainDue ? "Refresher due" : STATUS_LABELS[a.status] ?? a.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <CertificatesTab mine />
    </div>
  );
}

function CertificatesTab({ mine }: { mine: boolean }) {
  const [rows, setRows] = useState<Certificate[] | null>(null);
  const [history, setHistory] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (mine) params.set("view", "mine");
    if (history) params.set("history", "1");
    try { setRows((await api<{ certificates: Certificate[] }>(`/api/training/certificates?${params}`)).certificates); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [mine, history]);
  useEffect(() => { void load(); }, [load]);
  return (
    <Card title={mine ? "My certificates" : "Certificates"} action={
      <label className="flex items-center gap-2 text-xs text-slate-600"><input type="checkbox" checked={history} onChange={(e) => setHistory(e.target.checked)} /> Show superseded</label>
    }>
      <Notice error={error} />
      {!rows ? <Spinner /> : rows.length === 0 ? <EmptyState title="No certificates yet" /> : (
        <Table head={[...(mine ? [] : ["Employee"]), "Programme", "Certificate no.", "Certified", "Expires", "Status"]} minWidth={mine ? 560 : 720}>
          {rows.map((c) => (
            <tr key={c.id} className="hover:bg-slate-50/60">
              {!mine && <td className="td"><p className="font-medium">{c.employee.firstName} {c.employee.lastName}</p><p className="text-[11px] text-slate-500">{c.employee.employeeCode} · {c.employee.location?.name ?? "No plant"}</p></td>}
              <td className="td">{c.program?.title ?? "—"}</td>
              <td className="td font-mono text-xs">{c.certificateNo ?? "—"}</td>
              <td className="td text-xs">{fmtDate(c.certifiedOn)}</td>
              <td className="td text-xs">{c.expiresOn ? fmtDate(c.expiresOn) : "Does not expire"}</td>
              <td className="td"><Badge tone={certTone(c.state)}>{CERT_LABELS[c.state] ?? c.state}</Badge></td>
            </tr>
          ))}
        </Table>
      )}
    </Card>
  );
}
