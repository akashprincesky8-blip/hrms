"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarPlus } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtInstantDate, fmtTime, todayISO } from "@/lib/utils";
import { Notice, STATUS_LABELS, statusTone, Table, useSubmit, type Assignment, type Named, type Program, type TrainingSession } from "./shared";

interface ListData { sessions: TrainingSession[]; locations: Named[]; timezone: string; viewer: { canManage: boolean } }
interface RosterRow { id: string; employeeId: string; status: string; attended: boolean | null; score: number | null; employee: Assignment["employee"] }
interface Detail { session: TrainingSession & { program: { id: string; title: string; validityMonths: number | null } | null }; roster: RosterRow[]; timezone: string; viewer: { canManage: boolean } }

const sessionTone = (status: string) => (status === "SCHEDULED" ? "brand" : status === "COMPLETED" ? "green" : "slate");

export function SessionsTab() {
  const [range, setRange] = useState<"upcoming" | "past">("upcoming");
  const [locationId, setLocationId] = useState("");
  const [data, setData] = useState<ListData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const today = todayISO();
    const params = new URLSearchParams(range === "upcoming" ? { from: today } : { from: "2000-01-01", to: today });
    if (locationId) params.set("locationId", locationId);
    try { setData(await api<ListData>(`/api/training/sessions?${params}`)); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [range, locationId]);
  useEffect(() => { void load(); }, [load]);

  const tz = data?.timezone;
  const byDay = useMemo(() => {
    const groups = new Map<string, TrainingSession[]>();
    const list = range === "past" ? [...(data?.sessions ?? [])].reverse() : data?.sessions ?? [];
    for (const s of list) { const k = fmtInstantDate(s.startsAt, tz); groups.set(k, [...(groups.get(k) ?? []), s]); }
    return [...groups.entries()];
  }, [data, range, tz]);

  return (
    <div className="space-y-3">
      <Notice error={error} message={message} />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap gap-2">
          <select aria-label="Period" className="input w-40" value={range} onChange={(e) => setRange(e.target.value as typeof range)}>
            <option value="upcoming">Upcoming</option>
            <option value="past">Past</option>
          </select>
          <select aria-label="Plant" className="input w-44" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
            <option value="">All plants</option>
            {data?.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </div>
        {data?.viewer.canManage && <button className="btn-primary" onClick={() => setCreating(true)}><CalendarPlus size={15} /> Schedule session</button>}
      </div>
      <Card>
        {!data ? <Spinner /> : byDay.length === 0 ? <EmptyState title="No sessions in this period" /> : (
          <div className="space-y-4">
            {byDay.map(([dayLabel, sessions]) => (
              <section key={dayLabel} aria-label={dayLabel}>
                <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-400">{dayLabel}</p>
                <ul className="space-y-2">
                  {sessions.map((s) => (
                    <li key={s.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-100 px-3 py-2">
                      <div>
                        <p className="text-sm font-medium text-slate-800">{s.program?.title ?? "Training"} <Badge tone={sessionTone(s.status)}>{s.status}</Badge> {s.mine && <Badge tone={statusTone(s.mine.status)}>You: {STATUS_LABELS[s.mine.status] ?? s.mine.status}</Badge>}</p>
                        <p className="text-xs text-slate-500">{fmtTime(s.startsAt, tz)} – {fmtTime(s.endsAt, tz)} · {s.location?.name ?? "All plants"}{s.venue ? ` · ${s.venue}` : ""}{s.trainer ? ` · ${s.trainer}` : ""}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        <span className="text-xs text-slate-500">{s.seatsLeft ?? 0} of {s.capacity} seats left</span>
                        <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setOpenId(s.id)} aria-label={`Open session ${s.program?.title ?? ""} on ${dayLabel}`}>Open</button>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ))}
          </div>
        )}
      </Card>
      {creating && data && <CreateDialog locations={data.locations} onClose={() => setCreating(false)} onDone={async () => { setCreating(false); setMessage("Session scheduled"); await load(); }} />}
      {openId && <SessionDialog id={openId} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}

function CreateDialog({ locations, onClose, onDone }: { locations: Named[]; onClose: () => void; onDone: () => void }) {
  const [programs, setPrograms] = useState<Program[]>([]);
  const [form, setForm] = useState({ programId: "", locationId: "", startsAt: "", endsAt: "", venue: "", trainer: "", capacity: "30" });
  const { busy, run, errorView } = useSubmit(onDone);
  useEffect(() => { api<{ programs: Program[] }>("/api/training/programs").then((r) => setPrograms(r.programs.filter((p) => p.isActive))).catch(() => setPrograms([])); }, []);
  const set = (v: Partial<typeof form>) => setForm({ ...form, ...v });
  const chosen = programs.find((p) => p.id === form.programId);
  return (
    <Modal open onClose={onClose} title="Schedule a session">
      <div className="space-y-3 text-sm">
        <Field label="Programme">
          <select className="input" value={form.programId} onChange={(e) => set({ programId: e.target.value, locationId: programs.find((p) => p.id === e.target.value)?.locationId ?? form.locationId })}>
            <option value="">Select…</option>
            {programs.map((p) => <option key={p.id} value={p.id}>{p.title}</option>)}
          </select>
        </Field>
        <Field label="Plant" hint={chosen?.locationId ? "This programme is for one plant" : "Blank: open to every plant"}>
          <select className="input" value={form.locationId} disabled={!!chosen?.locationId} onChange={(e) => set({ locationId: e.target.value })}>
            <option value="">All plants</option>
            {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        </Field>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Starts"><input type="datetime-local" className="input" value={form.startsAt} onChange={(e) => set({ startsAt: e.target.value })} /></Field>
          <Field label="Ends"><input type="datetime-local" className="input" value={form.endsAt} min={form.startsAt || undefined} onChange={(e) => set({ endsAt: e.target.value })} /></Field>
          <Field label="Venue (optional)"><input className="input" value={form.venue} maxLength={200} onChange={(e) => set({ venue: e.target.value })} /></Field>
          <Field label="Trainer (optional)"><input className="input" value={form.trainer} maxLength={160} onChange={(e) => set({ trainer: e.target.value })} /></Field>
          <Field label="Seats"><input type="number" min={1} className="input" value={form.capacity} onChange={(e) => set({ capacity: e.target.value })} /></Field>
        </div>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !form.programId || !form.startsAt || !form.endsAt} onClick={() => run(() => post("/api/training/sessions", {
            programId: form.programId, locationId: form.locationId || null, startsAt: form.startsAt, endsAt: form.endsAt,
            venue: form.venue.trim() || null, trainer: form.trainer.trim() || null, capacity: Number(form.capacity) || 1,
          }))}>Schedule</button>
        </div>
      </div>
    </Modal>
  );
}

type SheetRow = { attended: boolean; result: "" | "PASSED" | "FAILED"; score: string; certificateNo: string };

function SessionDialog({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sheet, setSheet] = useState<Record<string, SheetRow>>({});
  const [certifiedOn, setCertifiedOn] = useState(todayISO());
  const [reason, setReason] = useState("");

  const reload = useCallback(async () => {
    try {
      const d = await api<Detail>(`/api/training/sessions/${id}`);
      setDetail(d); setError(null);
      setSheet(Object.fromEntries(d.roster.filter((r) => r.status === "ASSIGNED").map((r) => [r.id, { attended: r.attended ?? true, result: "", score: "", certificateNo: "" }])));
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [id]);
  useEffect(() => { void reload(); }, [reload]);

  async function act(fn: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await fn(); await reload(); onChanged(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }

  const s = detail?.session;
  const tz = detail?.timezone;
  const started = !!s && new Date(s.startsAt) <= new Date();
  const pending = Object.keys(sheet);
  return (
    <Modal open onClose={onClose} title={s ? `${s.program?.title ?? "Session"} — ${fmtInstantDate(s.startsAt, tz)}` : "Session"} wide>
      {!detail || !s ? (error ? <p role="alert" className="text-sm text-red-600">{error}</p> : <Spinner />) : (
        <div className="space-y-4 text-sm">
          <div className="flex flex-wrap items-center gap-2 text-slate-600">
            <Badge tone={sessionTone(s.status)}>{s.status}</Badge>
            <span>{fmtTime(s.startsAt, tz)} – {fmtTime(s.endsAt, tz)}{s.venue ? ` · ${s.venue}` : ""}{s.trainer ? ` · ${s.trainer}` : ""} · {s.seatsTaken ?? 0}/{s.capacity} seats</span>
          </div>
          {detail.roster.length === 0 ? <EmptyState title="Nobody booked yet" hint="Book employees from Assignments & nominations" /> : (
            <Table head={["Employee", "Status", ...(detail.viewer.canManage && started && s.status !== "CANCELLED" ? ["Attended", "Result", "Score", "Certificate no."] : [])]} minWidth={640}>
              {detail.roster.map((r) => {
                const row = sheet[r.id];
                const setRow = (v: Partial<SheetRow>) => setSheet({ ...sheet, [r.id]: { ...row, ...v } });
                return (
                  <tr key={r.id}>
                    <td className="td"><p className="font-medium">{r.employee.firstName} {r.employee.lastName}</p><p className="text-[11px] text-slate-500">{r.employee.employeeCode}</p></td>
                    <td className="td"><Badge tone={statusTone(r.status)}>{STATUS_LABELS[r.status] ?? r.status}</Badge>{r.score != null && <span className="ml-1 text-xs text-slate-500">{r.score}</span>}</td>
                    {detail.viewer.canManage && started && s.status !== "CANCELLED" && (row ? (
                      <>
                        <td className="td"><input type="checkbox" aria-label={`${r.employee.firstName} attended`} checked={row.attended} onChange={(e) => setRow({ attended: e.target.checked, ...(e.target.checked ? {} : { result: "" }) })} /></td>
                        <td className="td">
                          <select aria-label={`${r.employee.firstName} result`} className="input !py-1" value={row.result} disabled={!row.attended} onChange={(e) => setRow({ result: e.target.value as SheetRow["result"] })}>
                            <option value="">Not yet</option><option value="PASSED">Passed</option><option value="FAILED">Failed</option>
                          </select>
                        </td>
                        <td className="td"><input type="number" min={0} step="0.01" aria-label={`${r.employee.firstName} score`} className="input !py-1 w-20" value={row.score} disabled={!row.attended} onChange={(e) => setRow({ score: e.target.value })} /></td>
                        <td className="td"><input aria-label={`${r.employee.firstName} certificate number`} className="input !py-1 w-32" placeholder="Auto" value={row.certificateNo} disabled={row.result !== "PASSED"} maxLength={80} onChange={(e) => setRow({ certificateNo: e.target.value })} /></td>
                      </>
                    ) : <td className="td text-xs text-slate-400" colSpan={4}>Recorded</td>)}
                  </tr>
                );
              })}
            </Table>
          )}
          {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
          {detail.viewer.canManage && (
            <fieldset disabled={busy} className="space-y-3">
              {started && s.status !== "CANCELLED" && pending.length > 0 && (
                <div className="flex flex-wrap items-end gap-2 rounded-lg border border-slate-100 bg-slate-50 p-3">
                  <Field label="Certified on" hint="Certificates expire this date + the programme's validity"><input type="date" className="input" max={todayISO()} value={certifiedOn} onChange={(e) => setCertifiedOn(e.target.value)} /></Field>
                  <button className="btn-primary" onClick={() => act(() => post(`/api/training/sessions/${id}/attendance`, {
                    certifiedOn,
                    results: pending.map((assignmentId) => {
                      const r = sheet[assignmentId];
                      return { assignmentId, attended: r.attended, result: r.attended && r.result ? r.result : null, score: r.attended && r.score !== "" ? Number(r.score) : null, certificateNo: r.certificateNo.trim() || null };
                    }),
                  }))}>Save attendance & results</button>
                </div>
              )}
              {s.status === "SCHEDULED" && (
                <div className="flex flex-wrap items-end gap-2">
                  {started && <button className="btn-secondary" onClick={() => act(() => patch(`/api/training/sessions/${id}`, { action: "complete" }))}>Mark session completed</button>}
                  <Field label="Reason to cancel"><input className="input min-w-[220px]" value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} /></Field>
                  <button className="btn-danger" disabled={reason.trim().length < 2} onClick={() => { if (window.confirm("Cancel this session? Booked employees keep their assignment, unscheduled.")) void act(() => patch(`/api/training/sessions/${id}`, { action: "cancel", reason })); }}>Cancel session</button>
                </div>
              )}
            </fieldset>
          )}
        </div>
      )}
    </Modal>
  );
}
