"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { Plus, Trash2, Pencil } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { Cell } from "./roster-tab";
import { dayLabel, errorText, isoDate, weekdayShort, type DayCell, type Option, type PersonOption, type ShiftOption } from "./shared";

interface Step { shiftTypeId: string | null; days: number }
interface RotationAssignment { id: string; employeeId: string; startDate: string; endDate: string | null; offsetDays: number; employee: PersonOption }
interface Rotation { id: string; name: string; locationId: string | null; pattern: Step[]; cycleDays: number; isActive: boolean; assignments: RotationAssignment[] }

/** Each day of the cycle as a chip: shift code on its colour, or "Off". */
function PatternChips({ pattern, shifts, highlight }: { pattern: Step[]; shifts: Map<string, ShiftOption>; highlight?: number }) {
  const days = pattern.flatMap((step) => Array.from({ length: Math.max(0, step.days) }, () => step.shiftTypeId));
  return (
    <div className="flex flex-wrap gap-1">
      {days.map((id, i) => {
        const shift = id ? shifts.get(id) : null;
        return (
          <span key={i} title={`Day ${i + 1}: ${shift ? shift.name : "Week-off"}`} className={`inline-flex h-6 min-w-[1.75rem] items-center justify-center rounded px-1 text-[11px] font-semibold ${shift ? "text-white" : "bg-slate-100 text-slate-500"} ${highlight === i ? "ring-2 ring-brand-500 ring-offset-1" : ""}`} style={shift ? { backgroundColor: shift.color || "#4F46E5" } : undefined}>
            {shift ? shift.code : "Off"}
          </span>
        );
      })}
    </div>
  );
}

const emptyForm = { name: "", locationId: "", pattern: [{ shiftTypeId: "", days: 6 }, { shiftTypeId: null, days: 1 }] as { shiftTypeId: string | null; days: number }[] };

export default function RotationsTab({ shiftTypes, canManage }: { shiftTypes: ShiftOption[]; canManage: boolean }) {
  const [rotations, setRotations] = useState<Rotation[] | null>(null);
  const [locations, setLocations] = useState<Option[]>([]);
  const [employees, setEmployees] = useState<PersonOption[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; form: typeof emptyForm } | null>(null);
  const [formMsg, setFormMsg] = useState<string | null>(null);
  const [assignFor, setAssignFor] = useState<Rotation | null>(null);
  const [assign, setAssign] = useState({ employeeIds: [] as string[], startDate: isoDate(new Date()), endDate: "", startDay: 1, search: "" });
  const [assignMsg, setAssignMsg] = useState<string | null>(null);
  const [patternPreview, setPatternPreview] = useState<{ date: string; shiftTypeId: string | null }[]>([]);
  const [previewEmployee, setPreviewEmployee] = useState("");
  const [employeeDays, setEmployeeDays] = useState<DayCell[]>([]);
  const shifts = useMemo(() => new Map(shiftTypes.map((s) => [s.id, s])), [shiftTypes]);
  const plantName = (id: string | null) => (id ? locations.find((l) => l.id === id)?.name ?? "Plant" : "All plants");

  const load = useCallback(async () => {
    try {
      const data = await api<{ rotations: Rotation[] }>("/api/shifts/rotations");
      setRotations(data.rotations);
      setError(null);
    } catch (e) {
      setError(errorText(e));
      setRotations([]);
    }
  }, []);

  useEffect(() => {
    void load();
    void api<{ locations: Option[] }>("/api/locations").then((r) => setLocations(r.locations)).catch(() => undefined);
    if (canManage) void api<{ employees: PersonOption[] }>("/api/employees?view=options&for=shifts.manage").then((r) => setEmployees(r.employees)).catch(() => undefined);
  }, [load, canManage]);

  // Live preview of the rotation being assigned.
  useEffect(() => {
    if (!assignFor || !assign.startDate) return;
    const params = new URLSearchParams({ rotationId: assignFor.id, startDate: assign.startDate, offsetDays: String(Math.max(0, assign.startDay - 1)), days: "14" });
    void api<{ days: { date: string; shiftTypeId: string | null }[] }>(`/api/shifts/rotations/preview?${params}`).then((r) => setPatternPreview(r.days)).catch(() => setPatternPreview([]));
  }, [assignFor, assign.startDate, assign.startDay]);

  useEffect(() => {
    if (!previewEmployee) { setEmployeeDays([]); return; }
    void api<{ days: DayCell[] }>(`/api/shifts/rotations/preview?employeeId=${encodeURIComponent(previewEmployee)}&days=14`).then((r) => setEmployeeDays(r.days)).catch((e) => setError(errorText(e)));
  }, [previewEmployee]);

  async function saveRotation() {
    if (!editing) return;
    setFormMsg(null);
    const body = { name: editing.form.name, locationId: editing.form.locationId || null, pattern: editing.form.pattern.map((s) => ({ shiftTypeId: s.shiftTypeId || null, days: s.days })) };
    try {
      if (editing.id) await patch("/api/shifts/rotations", { id: editing.id, ...body });
      else await post("/api/shifts/rotations", body);
      setEditing(null);
      await load();
    } catch (e) {
      setFormMsg(errorText(e));
    }
  }

  async function toggleActive(r: Rotation) {
    try { await patch("/api/shifts/rotations", { id: r.id, isActive: !r.isActive }); await load(); } catch (e) { setError(errorText(e)); }
  }

  async function removeRotation(r: Rotation) {
    if (!window.confirm(`Delete the rotation "${r.name}"?`)) return;
    try { await del(`/api/shifts/rotations?id=${r.id}`); await load(); } catch (e) { setError(errorText(e)); }
  }

  async function saveAssign() {
    if (!assignFor) return;
    setAssignMsg(null);
    try {
      await post("/api/shifts/rotations/assignments", { rotationId: assignFor.id, employeeIds: assign.employeeIds, startDate: assign.startDate, endDate: assign.endDate || null, offsetDays: Math.max(0, assign.startDay - 1) });
      toast.success(`${assign.employeeIds.length} employee${assign.employeeIds.length === 1 ? "" : "s"} put on ${assignFor.name}`);
      setAssignFor(null);
      await load();
    } catch (e) {
      setAssignMsg(errorText(e));
    }
  }

  async function endAssignment(a: RotationAssignment) {
    const endDate = window.prompt(`Last day on this rotation for ${a.employee.firstName} (YYYY-MM-DD)`, isoDate(new Date()));
    if (!endDate) return;
    try { await patch("/api/shifts/rotations/assignments", { id: a.id, endDate }); await load(); } catch (e) { setError(errorText(e)); }
  }

  async function removeAssignment(a: RotationAssignment) {
    if (!window.confirm(`Remove ${a.employee.firstName}'s rotation starting ${fmtDate(a.startDate)}?`)) return;
    try { await del(`/api/shifts/rotations/assignments?id=${a.id}`); await load(); } catch (e) { setError(errorText(e)); }
  }

  if (!rotations) return <Spinner />;
  const today = isoDate(new Date());
  const form = editing?.form;
  const setStep = (i: number, change: Partial<Step>) => editing && setEditing({ ...editing, form: { ...editing.form, pattern: editing.form.pattern.map((s, j) => (j === i ? { ...s, ...change } : s)) } });
  const cycle = form ? form.pattern.reduce((n, s) => n + (Number(s.days) || 0), 0) : 0;
  const visibleEmployees = employees.filter((e) => `${e.firstName} ${e.lastName} ${e.employeeCode}`.toLowerCase().includes(assign.search.toLowerCase()));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-slate-500">Repeating patterns such as 6 days A, 1 off, 6 days B, 1 off. A rotation&apos;s off days replace the company weekly off for its employees.</p>
        {canManage && <button className="btn-primary" onClick={() => { setFormMsg(null); setEditing({ id: null, form: { ...emptyForm, pattern: emptyForm.pattern.map((s) => ({ ...s })) } }); }}><Plus size={15} /> New rotation</button>}
      </div>
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      {rotations.length === 0 ? <EmptyState title="No rotations yet" hint={canManage ? "Create a pattern, then assign employees to it" : undefined} /> : (
        <div className="grid gap-4 lg:grid-cols-2">
          {rotations.map((r) => (
            <Card key={r.id} title={r.name} subtitle={`${r.cycleDays}-day cycle · ${plantName(r.locationId)}`} action={<Badge tone={r.isActive ? "green" : "slate"}>{r.isActive ? "Active" : "Inactive"}</Badge>}>
              <PatternChips pattern={r.pattern} shifts={shifts} />
              {canManage && (
                <div className="mt-3 flex flex-wrap gap-3 text-xs">
                  {r.isActive && <button className="text-brand-700 underline" onClick={() => { setAssignMsg(null); setAssign({ employeeIds: [], startDate: today, endDate: "", startDay: 1, search: "" }); setAssignFor(r); }}>Assign employees</button>}
                  <button className="text-brand-700 underline" onClick={() => { setFormMsg(null); setEditing({ id: r.id, form: { name: r.name, locationId: r.locationId ?? "", pattern: r.pattern.map((s) => ({ ...s })) } }); }}><Pencil size={11} className="mr-0.5 inline" />Edit</button>
                  <button className="text-slate-600 underline" onClick={() => void toggleActive(r)}>{r.isActive ? "Deactivate" : "Activate"}</button>
                  {r.assignments.length === 0 && <button className="text-red-600 underline" onClick={() => void removeRotation(r)}><Trash2 size={11} className="mr-0.5 inline" />Delete</button>}
                </div>
              )}
              {r.assignments.length > 0 && (
                <table className="mt-3 w-full text-sm">
                  <thead className="border-b border-slate-100"><tr><th className="th">Employee</th><th className="th">From</th><th className="th">To</th><th className="th">Starts on day</th>{canManage && <th className="th" />}</tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {r.assignments.map((a) => (
                      <tr key={a.id}>
                        <td className="td">{a.employee.firstName} {a.employee.lastName} <span className="text-xs text-slate-400">{a.employee.employeeCode}</span></td>
                        <td className="td">{fmtDate(a.startDate)}</td>
                        <td className="td">{a.endDate ? fmtDate(a.endDate) : "ongoing"}</td>
                        <td className="td">{a.offsetDays + 1}</td>
                        {canManage && (
                          <td className="td whitespace-nowrap text-xs">
                            {a.startDate.slice(0, 10) >= today
                              ? <button className="text-red-600 underline" onClick={() => void removeAssignment(a)}>Remove</button>
                              : <button className="text-brand-700 underline" onClick={() => void endAssignment(a)}>End</button>}
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </Card>
          ))}
        </div>
      )}

      {canManage && employees.length > 0 && (
        <Card title="Preview an employee" subtitle="The next 14 days as attendance will see them (roster, rotation, holidays and leave)">
          <select className="input max-w-sm" aria-label="Employee to preview" value={previewEmployee} onChange={(e) => setPreviewEmployee(e.target.value)}>
            <option value="">Select employee</option>
            {employees.map((e) => <option key={e.id} value={e.id}>{e.firstName} {e.lastName} ({e.employeeCode})</option>)}
          </select>
          {employeeDays.length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
              {employeeDays.map((day) => (
                <div key={day.date} className="text-center">
                  <div className="text-[10px] uppercase text-slate-400">{weekdayShort(day.date)}</div>
                  <div className="mb-0.5 text-[11px] text-slate-500">{dayLabel(day.date)}</div>
                  <Cell day={day} />
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing?.id ? "Edit rotation" : "New rotation"} wide>
        {form && editing && (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Name"><input className="input" value={form.name} onChange={(e) => setEditing({ ...editing, form: { ...form, name: e.target.value } })} placeholder="6A-1-6B-1" /></Field>
              <Field label="Plant" hint="A plant rotation can use that plant's shifts and company-wide shifts">
                <select className="input" value={form.locationId} onChange={(e) => setEditing({ ...editing, form: { ...form, locationId: e.target.value } })}>
                  <option value="">All plants</option>
                  {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
                </select>
              </Field>
            </div>
            <div className="space-y-2">
              <p className="text-xs font-medium text-slate-600">Pattern</p>
              {form.pattern.map((step, i) => (
                <div key={i} className="flex items-center gap-2">
                  <select className="input" value={step.shiftTypeId ?? ""} onChange={(e) => setStep(i, { shiftTypeId: e.target.value || null })} aria-label={`Step ${i + 1} shift`}>
                    <option value="">Week-off</option>
                    {shiftTypes.filter((s) => !s.locationId || !form.locationId || s.locationId === form.locationId).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.code})</option>)}
                  </select>
                  <input type="number" min={1} max={366} className="input w-24" value={step.days} onChange={(e) => setStep(i, { days: Number(e.target.value) })} aria-label={`Step ${i + 1} days`} />
                  <span className="text-xs text-slate-500">days</span>
                  <button className="text-red-600" aria-label="Remove step" disabled={form.pattern.length === 1} onClick={() => setEditing({ ...editing, form: { ...form, pattern: form.pattern.filter((_, j) => j !== i) } })}><Trash2 size={14} /></button>
                </div>
              ))}
              <button className="btn-secondary" onClick={() => setEditing({ ...editing, form: { ...form, pattern: [...form.pattern, { shiftTypeId: shiftTypes[0]?.id ?? null, days: 1 }] } })}><Plus size={14} /> Add step</button>
            </div>
            <div>
              <p className="mb-1 text-xs text-slate-500">{cycle}-day cycle</p>
              <PatternChips pattern={form.pattern.map((s) => ({ shiftTypeId: s.shiftTypeId || null, days: Number(s.days) || 0 }))} shifts={shifts} />
            </div>
            {editing.id && <p className="text-[11px] text-slate-500">A pattern already followed in a processed payroll month cannot change; create a new rotation instead.</p>}
            {formMsg && <p className="text-xs text-red-600">{formMsg}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setEditing(null)}>Cancel</button>
              <button className="btn-primary" onClick={saveRotation} disabled={!form.name.trim()}>{editing.id ? "Save" : "Create"}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!assignFor} onClose={() => setAssignFor(null)} title={`Assign employees to ${assignFor?.name ?? ""}`} wide>
        {assignFor && (
          <div className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="From"><input type="date" className="input" value={assign.startDate} onChange={(e) => setAssign({ ...assign, startDate: e.target.value })} /></Field>
              <Field label="Until" hint="Leave empty for ongoing"><input type="date" className="input" value={assign.endDate} onChange={(e) => setAssign({ ...assign, endDate: e.target.value })} /></Field>
              <Field label="Start on cycle day" hint={`1 – ${assignFor.cycleDays}`}><input type="number" min={1} max={assignFor.cycleDays} className="input" value={assign.startDay} onChange={(e) => setAssign({ ...assign, startDay: Math.min(assignFor.cycleDays, Math.max(1, Number(e.target.value) || 1)) })} /></Field>
            </div>
            <PatternChips pattern={assignFor.pattern} shifts={shifts} highlight={assign.startDay - 1} />
            {patternPreview.length > 0 && (
              <div className="flex flex-wrap gap-2">
                {patternPreview.map((d) => {
                  const shift = d.shiftTypeId ? shifts.get(d.shiftTypeId) : null;
                  return (
                    <div key={d.date} className="text-center">
                      <div className="text-[10px] text-slate-400">{weekdayShort(d.date)} {d.date.slice(8)}</div>
                      <span className={`inline-block min-w-[2.25rem] rounded px-1.5 py-0.5 text-[11px] font-semibold ${shift ? "text-white" : "bg-slate-100 text-slate-500"}`} style={shift ? { backgroundColor: shift.color || "#4F46E5" } : undefined}>{shift ? shift.code : "WO"}</span>
                    </div>
                  );
                })}
              </div>
            )}
            <Field label={`Employees (${assign.employeeIds.length} selected)`}>
              <input className="input mb-2" placeholder="Search" aria-label="Search employees" value={assign.search} onChange={(e) => setAssign({ ...assign, search: e.target.value })} />
              <div className="max-h-56 space-y-1 overflow-y-auto rounded-lg border border-slate-100 p-2">
                {visibleEmployees.map((e) => (
                  <label key={e.id} className="flex items-center gap-2 text-sm">
                    <input type="checkbox" checked={assign.employeeIds.includes(e.id)} onChange={() => setAssign({ ...assign, employeeIds: assign.employeeIds.includes(e.id) ? assign.employeeIds.filter((id) => id !== e.id) : [...assign.employeeIds, e.id] })} />
                    {e.firstName} {e.lastName} <span className="text-xs text-slate-400">{e.employeeCode}</span>
                  </label>
                ))}
              </div>
            </Field>
            {assignFor.locationId && <p className="text-[11px] text-slate-500">Only employees at {plantName(assignFor.locationId)} can follow this rotation.</p>}
            {assignMsg && <p className="text-xs text-red-600">{assignMsg}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setAssignFor(null)}>Cancel</button>
              <button className="btn-primary" onClick={saveAssign} disabled={!assign.employeeIds.length || !assign.startDate}>Assign</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
