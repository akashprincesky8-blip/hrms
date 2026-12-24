"use client";

import { useState } from "react";
import { HardHat } from "lucide-react";
import { Field, Modal } from "@/components/ui";
import { post } from "@/lib/client";
import { type Candidate, ErrorNote, type ListData, PersonPicker, localInput, toIso } from "./shared";

/** Report a near miss, injury, property damage or hazard. */
export function ReportDialog({ data, onClose, onDone }: { data: ListData; onClose: () => void; onDone: (incidentNo: string) => void }) {
  const [type, setType] = useState("NEAR_MISS");
  const [severity, setSeverity] = useState("LOW");
  const [occurredAt, setOccurredAt] = useState(localInput(new Date()));
  const [locationId, setLocationId] = useState(data.plants.length === 1 ? data.plants[0].id : "");
  const [area, setArea] = useState("");
  const [description, setDescription] = useState("");
  const [injured, setInjured] = useState<Candidate | null>(null);
  const [injuryNature, setInjuryNature] = useState("");
  const [bodyPart, setBodyPart] = useState("");
  const [lostDays, setLostDays] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const injury = type === "INJURY";

  async function submit() {
    setBusy(true); setError(null);
    try {
      const res = await post<{ incident: { incidentNo: string } }>("/api/safety/incidents", {
        type, severity, description, occurredAt: toIso(occurredAt), locationId: locationId || null, area: area || null,
        ...(injury ? { injuredEmployeeId: injured?.id ?? null, injuryNature: injuryNature || null, bodyPart: bodyPart || null, lostDays: lostDays === "" ? null : Number(lostDays) } : {}),
      });
      onDone(res.incident.incidentNo);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => !busy && onClose()} title="Report a safety incident" wide>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">Report anything unsafe, including near misses. The safety team is told straight away.</p>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="What kind">
            <select className="input" value={type} onChange={(e) => setType(e.target.value)}>
              {data.types.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
            </select>
          </Field>
          <Field label="Severity">
            <select className="input" value={severity} onChange={(e) => setSeverity(e.target.value)}>
              {data.severities.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </Field>
          <Field label="When it happened">
            <input type="datetime-local" className="input" max={localInput(new Date())} value={occurredAt} onChange={(e) => setOccurredAt(e.target.value)} />
          </Field>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Plant" hint="Leave blank to use your own plant">
            <select className="input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
              <option value="">My plant</option>
              {data.plants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </Field>
          <Field label="Area / spot"><input className="input" value={area} maxLength={200} placeholder="e.g. Press shop, line 2" onChange={(e) => setArea(e.target.value)} /></Field>
        </div>
        <Field label="What happened">
          <textarea className="input min-h-[100px]" value={description} maxLength={4000} onChange={(e) => setDescription(e.target.value)} />
        </Field>
        {injury && (
          <div className="space-y-3 rounded-lg border border-slate-200 p-3">
            <Field label="Injured person" hint={data.viewer.canNameInjured ? undefined : "You can name only yourself; mention anyone else in the description."}>
              <PersonPicker purpose="injured" label="Find injured person" value={injured} onChange={setInjured} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Nature of injury"><input className="input" value={injuryNature} maxLength={200} placeholder="e.g. Cut, burn" onChange={(e) => setInjuryNature(e.target.value)} /></Field>
              <Field label="Body part"><input className="input" value={bodyPart} maxLength={120} onChange={(e) => setBodyPart(e.target.value)} /></Field>
              <Field label="Days lost (if known)"><input type="number" min={0} max={3650} className="input" value={lostDays} onChange={(e) => setLostDays(e.target.value)} /></Field>
            </div>
          </div>
        )}
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !description.trim()} onClick={submit}><HardHat size={14} /> {busy ? "Reporting..." : "Report incident"}</button>
        </div>
      </div>
    </Modal>
  );
}
