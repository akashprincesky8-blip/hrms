"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui";
import { api } from "@/lib/client";

export type Option = { value: string; label: string };
export type Plant = { id: string; name: string };
export type PersonView = { id: string; code: string; name: string } | { hidden: true };
export type IncidentAction = "investigate" | "update" | "close" | "reopen" | "mark-reported";
export type Tone = "slate" | "green" | "red" | "amber" | "brand" | "blue";

export interface Incident {
  id: string; incidentNo: string | null;
  type: string; typeLabel: string; severity: string; severityLabel: string; status: string; statusLabel: string;
  description: string; occurredAt: string | null; reportedAt: string; closedAt: string | null; updatedAt: string;
  plant: Plant | null; area: string | null;
  reporter: PersonView | null; injured: PersonView | null; injuryNature: string | null; bodyPart: string | null;
  lostDays: number | null; lostTime: boolean;
  rootCause: string | null; correctiveAction: string | null; actionOwner: PersonView | null; actionDueOn: string | null; actionOverdue: boolean;
  reportable: boolean; authorityReportedOn: string | null; authorityRef: string | null; reportPending: boolean;
  canManage: boolean; actions: IncidentAction[];
}
export interface Viewer { employeeId: string | null; canReport: boolean; canManage: boolean; viewScope: string; manageScope: string; canNameInjured: boolean }
export interface ListData {
  incidents: Incident[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
  plants: Plant[]; types: Option[]; severities: Option[]; statuses: Option[]; viewer: Viewer;
}
export interface HistoryItem { action: string; at: string; by: string | null; note: string | null }
export interface Detail { incident: Incident; history: HistoryItem[] }

export const STATUS_TONE: Record<string, Tone> = { OPEN: "amber", INVESTIGATING: "blue", CLOSED: "green" };
export const SEVERITY_TONE: Record<string, Tone> = { LOW: "slate", MEDIUM: "amber", HIGH: "red", CRITICAL: "red" };

export function StatusBadge({ incident }: { incident: Pick<Incident, "status" | "statusLabel"> }) {
  return <Badge tone={STATUS_TONE[incident.status] ?? "slate"}>{incident.statusLabel}</Badge>;
}
export function SeverityBadge({ incident }: { incident: Pick<Incident, "severity" | "severityLabel"> }) {
  return <Badge tone={SEVERITY_TONE[incident.severity] ?? "slate"}>{incident.severityLabel}</Badge>;
}

export const personLabel = (p: PersonView | null | undefined) => (!p ? "—" : "hidden" in p ? "Another employee" : `${p.name} (${p.code})`);

export const when = (value: string | null) =>
  value ? new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hour12: true }) : "—";

/** `<input type="datetime-local">` value for a Date, in the browser's time zone. */
export function localInput(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export const toIso = (local: string) => (local ? new Date(local).toISOString() : null);

export function ErrorNote({ message }: { message: string | null }) {
  return message ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{message}</p> : null;
}

type Candidate = { id: string; code: string; name: string; plant: string | null };

/** Search the employees the viewer may name (injured person or action owner). */
export function PersonPicker({ purpose, value, onChange, label }: { purpose: "injured" | "owner"; value: Candidate | null; onChange: (person: Candidate | null) => void; label: string }) {
  const [q, setQ] = useState("");
  const [people, setPeople] = useState<Candidate[]>([]);
  useEffect(() => {
    if (value) return;
    const timer = setTimeout(() => {
      api<{ employees: Candidate[] }>(`/api/safety/people?purpose=${purpose}&q=${encodeURIComponent(q.trim())}`).then((r) => setPeople(r.employees)).catch(() => setPeople([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [q, value, purpose]);
  if (value) {
    return (
      <div className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-sm">
        <span>{value.name} <span className="text-xs text-slate-400">{value.code}{value.plant ? ` · ${value.plant}` : ""}</span></span>
        <button type="button" className="text-xs font-medium text-brand-700 hover:underline" onClick={() => onChange(null)}>Change</button>
      </div>
    );
  }
  return (
    <div>
      <input aria-label={label} className="input" placeholder="Search name or employee code" value={q} onChange={(e) => setQ(e.target.value)} />
      {people.length > 0 && (
        <ul className="mt-1 max-h-40 overflow-auto rounded-lg border border-slate-200 text-sm">
          {people.map((p) => (
            <li key={p.id}>
              <button type="button" className="w-full px-3 py-1.5 text-left hover:bg-slate-50" onClick={() => onChange(p)}>
                {p.name} <span className="text-xs text-slate-400">{p.code}{p.plant ? ` · ${p.plant}` : ""}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
export type { Candidate };

/** A person from the incident as a picker value (null when hidden or absent). */
export const asCandidate = (p: PersonView | null): Candidate | null => (p && !("hidden" in p) ? { id: p.id, code: p.code, name: p.name, plant: null } : null);
