"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { Field, Modal, Spinner } from "@/components/ui";
import { api, patch } from "@/lib/client";
import { fmtDate, todayISO } from "@/lib/utils";
import {
  type Candidate, type Detail, ErrorNote, type Incident, type IncidentAction, type ListData, PersonPicker, SeverityBadge, StatusBadge,
  asCandidate, localInput, personLabel, toIso, when,
} from "./shared";

const ACTION_LABEL: Record<IncidentAction, string> = { investigate: "Investigate", update: "Edit", close: "Close", reopen: "Reopen", "mark-reported": "Record authority report" };
const HISTORY_LABEL: Record<string, string> = {
  SAFETY_INCIDENT_REPORTED: "Reported", SAFETY_INCIDENT_INVESTIGATE: "Investigation updated", SAFETY_INCIDENT_UPDATE: "Edited",
  SAFETY_INCIDENT_CLOSE: "Closed", SAFETY_INCIDENT_REOPEN: "Reopened", SAFETY_INCIDENT_AUTHORITY_REPORTED: "Authority report recorded",
};

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-3 gap-2 py-1">
      <dt className="text-xs text-slate-500">{label}</dt>
      <dd className="col-span-2 whitespace-pre-wrap text-sm text-slate-800">{children}</dd>
    </div>
  );
}

/** One incident: details, history and (for those who manage it) the next steps. */
export function IncidentPanel({ id, data, onClose, onChanged }: { id: string; data: ListData; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<IncidentAction | null>(null);

  const load = useCallback(async () => {
    try {
      setDetail(await api<Detail>(`/api/safety/incidents/${encodeURIComponent(id)}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load the incident");
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  const i = detail?.incident;
  return (
    <Modal open onClose={onClose} title={i ? `Incident ${i.incidentNo ?? ""}`.trim() : "Incident"} wide>
      <ErrorNote message={error} />
      {!detail && !error && <Spinner />}
      {i && (
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <StatusBadge incident={i} /><SeverityBadge incident={i} />
            <span className="text-xs text-slate-500">{i.typeLabel}</span>
            {i.lostTime && <span className="text-xs font-medium text-red-700">Lost-time injury</span>}
            {i.actionOverdue && <span className="text-xs font-medium text-red-700">Action overdue</span>}
            {i.reportPending && <span className="text-xs font-medium text-amber-700">Authority report pending</span>}
          </div>
          <dl className="divide-y divide-slate-50">
            <Row label="Happened">{when(i.occurredAt)}</Row>
            <Row label="Reported">{when(i.reportedAt)} by {personLabel(i.reporter)}</Row>
            <Row label="Plant / area">{i.plant?.name ?? "No plant"}{i.area ? ` · ${i.area}` : ""}</Row>
            <Row label="What happened">{i.description}</Row>
            {i.type === "INJURY" && <Row label="Injured">{personLabel(i.injured)}{i.injuryNature ? ` · ${i.injuryNature}` : ""}{i.bodyPart ? ` · ${i.bodyPart}` : ""}</Row>}
            {i.type === "INJURY" && <Row label="Days lost">{i.lostDays ?? "—"}</Row>}
            <Row label="Root cause">{i.rootCause || "—"}</Row>
            <Row label="Corrective action">{i.correctiveAction || "—"}</Row>
            <Row label="Action owner">{personLabel(i.actionOwner)}{i.actionDueOn ? ` · due ${fmtDate(i.actionDueOn)}` : ""}</Row>
            <Row label="Reportable">{i.reportable ? (i.authorityReportedOn ? `Yes · reported ${fmtDate(i.authorityReportedOn)}, ref ${i.authorityRef ?? "—"}` : "Yes · not yet reported") : "No"}</Row>
            {i.closedAt && <Row label="Closed">{when(i.closedAt)}</Row>}
          </dl>

          {i.canManage && i.actions.length > 0 && !mode && (
            <div className="flex flex-wrap gap-2">
              {i.actions.map((a) => <button key={a} className={a === "close" ? "btn-primary" : "btn-secondary"} onClick={() => setMode(a)}>{ACTION_LABEL[a]}</button>)}
            </div>
          )}
          {mode && <ActionForm incident={i} mode={mode} data={data} onCancel={() => setMode(null)} onDone={(next) => { setDetail(next); setMode(null); onChanged(); }} />}

          {detail.history.length > 0 && (
            <div>
              <h3 className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">History</h3>
              <ul className="space-y-1 text-xs text-slate-600">
                {detail.history.map((h, n) => (
                  <li key={n}>{when(h.at)} · {HISTORY_LABEL[h.action] ?? h.action}{h.by ? ` by ${h.by}` : ""}{h.note ? `: ${h.note}` : ""}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </Modal>
  );
}

function ActionForm({ incident: i, mode, data, onCancel, onDone }: { incident: Incident; mode: IncidentAction; data: ListData; onCancel: () => void; onDone: (detail: Detail) => void }) {
  const [rootCause, setRootCause] = useState(i.rootCause ?? "");
  const [correctiveAction, setCorrectiveAction] = useState(i.correctiveAction ?? "");
  const [owner, setOwner] = useState<Candidate | null>(asCandidate(i.actionOwner));
  const [dueOn, setDueOn] = useState(i.actionDueOn ?? "");
  const [lostDays, setLostDays] = useState(i.lostDays == null ? "" : String(i.lostDays));
  const [note, setNote] = useState("");
  const [reportedOn, setReportedOn] = useState(todayISO());
  const [authorityRef, setAuthorityRef] = useState("");
  // Edit
  const [type, setType] = useState(i.type);
  const [severity, setSeverity] = useState(i.severity);
  const [description, setDescription] = useState(i.description);
  const [occurredAt, setOccurredAt] = useState(i.occurredAt ? localInput(new Date(i.occurredAt)) : "");
  const [locationId, setLocationId] = useState(i.plant?.id ?? "");
  const [area, setArea] = useState(i.area ?? "");
  const [injured, setInjured] = useState<Candidate | null>(asCandidate(i.injured));
  const [injuryNature, setInjuryNature] = useState(i.injuryNature ?? "");
  const [bodyPart, setBodyPart] = useState(i.bodyPart ?? "");
  const [reportable, setReportable] = useState(i.reportable);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ownerHidden = !!i.actionOwner && "hidden" in i.actionOwner;
  const injuredHidden = !!i.injured && "hidden" in i.injured;
  const days = lostDays === "" ? null : Number(lostDays);

  function body(): Record<string, unknown> {
    switch (mode) {
      case "investigate":
        return { action: mode, rootCause: rootCause || null, correctiveAction: correctiveAction || null, ...(ownerHidden && !owner ? {} : { actionOwnerId: owner?.id ?? null }), actionDueOn: dueOn || null, ...(note ? { note } : {}) };
      case "close":
        return { action: mode, rootCause, correctiveAction, ...(i.type === "INJURY" ? { lostDays: days } : {}), ...(note ? { note } : {}) };
      case "reopen":
        return { action: mode, reason: note };
      case "mark-reported":
        return { action: mode, authorityReportedOn: reportedOn, authorityRef };
      case "update":
        return {
          action: mode, type, severity, description, occurredAt: toIso(occurredAt), locationId: locationId || null, area: area || null, reportable,
          ...(type === "INJURY"
            ? { ...(injuredHidden && !injured ? {} : { injuredEmployeeId: injured?.id ?? null }), injuryNature: injuryNature || null, bodyPart: bodyPart || null, lostDays: days }
            : { injuredEmployeeId: null, injuryNature: null, bodyPart: null, lostDays: null }),
        };
    }
  }

  async function submit() {
    setBusy(true); setError(null);
    try {
      onDone(await patch<Detail>(`/api/safety/incidents/${encodeURIComponent(i.id)}`, body()));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save");
    } finally {
      setBusy(false);
    }
  }

  const valid =
    mode === "close" ? !!rootCause.trim() && !!correctiveAction.trim()
      : mode === "reopen" ? !!note.trim()
        : mode === "mark-reported" ? !!reportedOn && !!authorityRef.trim()
          : mode === "update" ? !!description.trim() : true;

  return (
    <div className="space-y-3 rounded-lg border border-slate-200 bg-slate-50/60 p-3">
      <h3 className="text-sm font-semibold text-slate-800">{ACTION_LABEL[mode]}</h3>
      {mode === "update" && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Kind"><select className="input" value={type} onChange={(e) => setType(e.target.value)}>{data.types.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}</select></Field>
            <Field label="Severity"><select className="input" value={severity} onChange={(e) => setSeverity(e.target.value)}>{data.severities.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}</select></Field>
            <Field label="When it happened"><input type="datetime-local" className="input" value={occurredAt} onChange={(e) => setOccurredAt(e.target.value)} /></Field>
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Plant">
              <select className="input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
                <option value="">No plant</option>
                {data.plants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Area / spot"><input className="input" value={area} maxLength={200} onChange={(e) => setArea(e.target.value)} /></Field>
          </div>
          <Field label="What happened"><textarea className="input min-h-[80px]" value={description} maxLength={4000} onChange={(e) => setDescription(e.target.value)} /></Field>
          {type === "INJURY" && (
            <>
              <Field label="Injured person" hint={injuredHidden && !injured ? "Outside your scope; left unchanged unless you pick someone." : undefined}>
                <PersonPicker purpose="injured" label="Find injured person" value={injured} onChange={setInjured} />
              </Field>
              <div className="grid gap-3 sm:grid-cols-3">
                <Field label="Nature of injury"><input className="input" value={injuryNature} maxLength={200} onChange={(e) => setInjuryNature(e.target.value)} /></Field>
                <Field label="Body part"><input className="input" value={bodyPart} maxLength={120} onChange={(e) => setBodyPart(e.target.value)} /></Field>
                <Field label="Days lost"><input type="number" min={0} max={3650} className="input" value={lostDays} onChange={(e) => setLostDays(e.target.value)} /></Field>
              </div>
            </>
          )}
          <label className="flex items-center gap-2 text-sm text-slate-700">
            <input type="checkbox" checked={reportable} onChange={(e) => setReportable(e.target.checked)} />
            Reportable to the authority
          </label>
          <p className="text-[11px] text-slate-500">This register does not generate statutory forms. File any notice with the authority yourself, then record the date and reference here.</p>
        </>
      )}
      {(mode === "investigate" || mode === "close") && (
        <>
          <Field label="Root cause"><textarea className="input min-h-[70px]" value={rootCause} maxLength={4000} onChange={(e) => setRootCause(e.target.value)} /></Field>
          <Field label="Corrective action"><textarea className="input min-h-[70px]" value={correctiveAction} maxLength={4000} onChange={(e) => setCorrectiveAction(e.target.value)} /></Field>
        </>
      )}
      {mode === "investigate" && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Action owner" hint={ownerHidden && !owner ? "Outside your scope; left unchanged unless you pick someone." : "They are notified when assigned."}>
            <PersonPicker purpose="owner" label="Find action owner" value={owner} onChange={setOwner} />
          </Field>
          <Field label="Action due on"><input type="date" className="input" value={dueOn} onChange={(e) => setDueOn(e.target.value)} /></Field>
        </div>
      )}
      {mode === "close" && i.type === "INJURY" && (
        <Field label="Days lost"><input type="number" min={0} max={3650} className="input w-32" value={lostDays} onChange={(e) => setLostDays(e.target.value)} /></Field>
      )}
      {(mode === "investigate" || mode === "close" || mode === "reopen") && (
        <Field label={mode === "reopen" ? "Why reopen" : "Note (optional)"}><input className="input" value={note} maxLength={2000} onChange={(e) => setNote(e.target.value)} /></Field>
      )}
      {mode === "mark-reported" && (
        <>
          <p className="text-xs text-slate-600">Record when the incident was reported to the authority and the reference they gave. No form is generated here.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Reported on"><input type="date" className="input" max={todayISO()} value={reportedOn} onChange={(e) => setReportedOn(e.target.value)} /></Field>
            <Field label="Authority reference"><input className="input" value={authorityRef} maxLength={200} onChange={(e) => setAuthorityRef(e.target.value)} /></Field>
          </div>
        </>
      )}
      <ErrorNote message={error} />
      <div className="flex justify-end gap-2">
        <button className="btn-secondary" disabled={busy} onClick={onCancel}>Back</button>
        <button className="btn-primary" disabled={busy || !valid} onClick={submit}>{busy ? "Saving..." : ACTION_LABEL[mode]}</button>
      </div>
    </div>
  );
}
