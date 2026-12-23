"use client";

import { useCallback, useEffect, useState } from "react";
import { Moon, Sun, Plus, Pencil, Trash2 } from "lucide-react";
import { register, post } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState } from "@/components/ui";
import { cn, fmtDate, fmtTime } from "@/lib/utils";
import RosterTab from "./roster-tab";
import RotationsTab from "./rotations-tab";
import SwapsTab from "./swaps-tab";
import HolidaysTab from "./holidays-tab";

const TABS = [
  { key: "shifts", label: "Shift types" },
  { key: "roster", label: "Roster" },
  { key: "rotations", label: "Rotations" },
  { key: "swaps", label: "Swaps" },
  { key: "holidays", label: "Holidays" },
] as const;
type Tab = (typeof TABS)[number]["key"];

interface ShiftType {
  id: string;
  name: string;
  code: string;
  startTime: string;
  endTime: string;
  graceMinutes: number;
  breakMinutes: number;
  isNightShift: boolean;
  workingDays: number;
  color: string;
  locationId: string | null;
  _count: { assignments: number };
}

interface Assignment {
  id: string;
  startDate: string;
  endDate: string | null;
  employeeId: string;
  employee: { firstName: string; lastName: string; employeeCode: string };
  shiftType: ShiftType;
}

export default function ShiftsPage() {
  const [shiftTypes, setShiftTypes] = useState<ShiftType[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  const [canManage, setCanManage] = useState(false);
  const [hasEmployee, setHasEmployee] = useState(false);
  const [tab, setTab] = useState<Tab>("shifts");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  /** Shift type being edited in the create/edit dialog (null = new shift). */
  const [editId, setEditId] = useState<string | null>(null);
  const [editAssignment, setEditAssignment] = useState<{ id: string; label: string; shiftTypeId: string; startDate: string } | null>(null);
  const [assignOpen, setAssignOpen] = useState(false);
  const [form, setForm] = useState({ name: "", code: "", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, isNightShift: false, workingDays: 6 });
  const [assignForm, setAssignForm] = useState({ employeeId: "", shiftTypeId: "", startDate: fmtDateISO(new Date()) });
  const [employees, setEmployees] = useState<{ id: string; firstName: string; lastName: string; employeeCode: string }[]>([]);
  // One message per dialog, cleared whenever a dialog opens.
  const [createMsg, setCreateMsg] = useState<string | null>(null);
  const [assignMsg, setAssignMsg] = useState<string | null>(null);
  const [editMsg, setEditMsg] = useState<string | null>(null);
  const today = fmtDateISO(new Date());
  const emptyShift = { name: "", code: "", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, isNightShift: false, workingDays: 6 };

  function openCreate(shift?: ShiftType) {
    setCreateMsg(null);
    setEditId(shift?.id ?? null);
    setForm(shift ? { name: shift.name, code: shift.code, startTime: shift.startTime, endTime: shift.endTime, graceMinutes: shift.graceMinutes, breakMinutes: shift.breakMinutes, isNightShift: shift.isNightShift, workingDays: shift.workingDays } : emptyShift);
    setCreateOpen(true);
  }

  function fmtDateISO(d: Date) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await register<{ shiftTypes: ShiftType[]; assignments: Assignment[]; isApprover: boolean; canManage: boolean; hasEmployee: boolean }, "assignments">("/api/shifts", "assignments");
      setShiftTypes(data.shiftTypes);
      setAssignments(data.assignments);
      setIsApprover(data.isApprover);
      setCanManage(data.canManage);
      setHasEmployee(data.hasEmployee);
      if (data.canManage) {
        const empData = await register<{ employees: typeof employees }, "employees">("/api/employees?pageSize=200", "employees");
        setEmployees(empData.employees);
      }
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Deep links such as /shifts?tab=swaps (swap notifications).
  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get("tab");
    if (TABS.some((t) => t.key === wanted)) setTab(wanted as Tab);
  }, []);

  function selectTab(next: Tab) {
    setTab(next);
    const url = new URL(window.location.href);
    if (next === "shifts") url.searchParams.delete("tab"); else url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url);
  }

  async function createShift() {
    setCreateMsg(null);
    try {
      if (editId) {
        const { code: _code, ...changes } = form;
        void _code;
        await post("/api/shifts", { action: "update", id: editId, ...changes });
      } else {
        await post("/api/shifts", { action: "create", ...form });
      }
      setCreateOpen(false);
      await load();
    } catch (e) {
      setCreateMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function deleteShift(shift: ShiftType) {
    if (!window.confirm(`Delete the shift type "${shift.name}"?`)) return;
    setError(null);
    try {
      await post("/api/shifts", { action: "delete", id: shift.id });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    }
  }

  async function assignShift() {
    setAssignMsg(null);
    try {
      await post("/api/shifts", { action: "assign", ...assignForm });
      setAssignOpen(false);
      await load();
    } catch (e) {
      setAssignMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function saveAssignment() {
    if (!editAssignment) return;
    setEditMsg(null);
    try {
      await post("/api/shifts", { action: "update-assignment", id: editAssignment.id, shiftTypeId: editAssignment.shiftTypeId, startDate: editAssignment.startDate });
      setEditAssignment(null);
      await load();
    } catch (e) {
      setEditMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function removeAssignment(a: Assignment) {
    if (!window.confirm(`Remove ${a.employee.firstName}'s ${a.shiftType.name} assignment from ${fmtDate(a.startDate)}? The previous shift continues instead.`)) return;
    setError(null);
    try {
      await post("/api/shifts", { action: "delete-assignment", id: a.id });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    }
  }

  if (loading) return <Spinner />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Shifts & roster</h1>
          <p className="text-sm text-slate-500">General, morning, afternoon and night shifts for every industry</p>
        </div>
        {canManage && tab === "shifts" && (
          <div className="flex gap-2">
            <button className="btn-secondary" onClick={() => { setAssignMsg(null); setAssignOpen(true); }}>Assign shift</button>
            <button className="btn-primary" onClick={() => openCreate()}><Plus size={15} /> New shift</button>
          </div>
        )}
      </div>

      <div role="tablist" aria-label="Shift sections" className="flex gap-1 overflow-x-auto rounded-xl border border-slate-200 bg-white p-1">
        {TABS.filter((t) => t.key !== "rotations" || isApprover).map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`tab-${t.key}`}
            aria-selected={tab === t.key}
            aria-controls={`panel-${t.key}`}
            onClick={() => selectTab(t.key)}
            className={cn("min-h-[44px] flex-1 whitespace-nowrap rounded-lg px-4 text-sm font-medium transition", tab === t.key ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50")}
          >
            {t.label}
          </button>
        ))}
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      {tab !== "shifts" && (
        <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
          {tab === "roster" && <RosterTab shiftTypes={shiftTypes} />}
          {tab === "rotations" && <RotationsTab shiftTypes={shiftTypes} canManage={canManage} />}
          {tab === "swaps" && <SwapsTab hasEmployee={hasEmployee} canManage={canManage} />}
          {tab === "holidays" && <HolidaysTab canManage={canManage} />}
        </div>
      )}

      {tab === "shifts" && (<div role="tabpanel" id="panel-shifts" aria-labelledby="tab-shifts" className="space-y-5">
      {/* Shift type cards */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {shiftTypes.map((s) => (
          <Card key={s.id}>
            <div className="flex items-start justify-between">
              <span className={`rounded-lg p-2 ${s.isNightShift ? "bg-indigo-50 text-indigo-600" : "bg-amber-50 text-amber-600"}`}>
                {s.isNightShift ? <Moon size={18} /> : <Sun size={18} />}
              </span>
              <Badge tone={s.isNightShift ? "brand" : "amber"}>{s.code}</Badge>
            </div>
            <p className="mt-2.5 font-semibold text-slate-800">{s.name}</p>
            <p className="text-sm text-slate-500">{fmtTime(`2000-01-01T${s.startTime}:00`)} – {fmtTime(`2000-01-01T${s.endTime}:00`)}</p>
            <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-slate-500">
              <span className="rounded bg-slate-100 px-1.5 py-0.5">grace {s.graceMinutes}m</span>
              <span className="rounded bg-slate-100 px-1.5 py-0.5">{s.workingDays}d/week</span>
              <span className="rounded bg-slate-100 px-1.5 py-0.5">{s._count.assignments} assignments</span>
            </div>
            {canManage && (
              <div className="mt-2 flex gap-3 text-xs">
                <button className="text-brand-700 underline" onClick={() => openCreate(s)}><Pencil size={11} className="mr-0.5 inline" />Edit</button>
                {s._count.assignments === 0 && <button className="text-red-600 underline" onClick={() => void deleteShift(s)}><Trash2 size={11} className="mr-0.5 inline" />Delete</button>}
              </div>
            )}
          </Card>
        ))}
        {shiftTypes.length === 0 && <EmptyState title="No shift types yet" hint="Create your first shift type" />}
      </div>

      {/* Roster */}
      <Card title={isApprover ? "Current and upcoming roster" : "Your current and upcoming roster"}>
          {assignments.length === 0 ? (
            <EmptyState title="No active assignments" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[560px]">
                <thead className="border-b border-slate-100">
                  <tr>
                    <th className="th">Employee</th>
                    <th className="th">Shift</th>
                    <th className="th">From</th>
                    <th className="th">To</th>
                    {canManage && <th className="th"></th>}
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {assignments.map((a) => (
                    <tr key={a.id} className="hover:bg-slate-50/60">
                      <td className="td font-medium">{a.employee.firstName} {a.employee.lastName} <span className="text-xs text-slate-400">{a.employee.employeeCode}</span></td>
                      <td className="td"><Badge tone={a.shiftType.isNightShift ? "brand" : "amber"}>{a.shiftType.name}</Badge></td>
                      <td className="td">{fmtDate(a.startDate)}</td>
                      <td className="td">{a.endDate ? fmtDate(a.endDate) : "ongoing"}</td>
                      {canManage && (
                        <td className="td whitespace-nowrap text-xs">
                          {a.startDate.slice(0, 10) >= today ? (
                            <>
                              <button className="mr-3 text-brand-700 underline" onClick={() => { setEditMsg(null); setEditAssignment({ id: a.id, label: `${a.employee.firstName} ${a.employee.lastName}`, shiftTypeId: a.shiftType.id, startDate: a.startDate.slice(0, 10) }); }}>Edit</button>
                              <button className="text-red-600 underline" onClick={() => void removeAssignment(a)}>Remove</button>
                            </>
                          ) : (
                            <span className="text-slate-400" title="Started assignments are history; assign a new shift from a future date">in effect</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Card>
      </div>)}

      {/* Create shift modal */}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title={editId ? "Edit shift type" : "Create shift type"}>
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Name"><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Night Shift C" /></Field>
            <Field label="Code" hint={editId ? "The code cannot be changed" : undefined}><input className="input" value={form.code} disabled={!!editId} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="C" /></Field>
            <Field label="Start time"><input type="time" className="input" value={form.startTime} onChange={(e) => setForm({ ...form, startTime: e.target.value })} /></Field>
            <Field label="End time" hint="If end ≤ start, it is an overnight shift"><input type="time" className="input" value={form.endTime} onChange={(e) => setForm({ ...form, endTime: e.target.value })} /></Field>
          </div>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Grace minutes" hint="Check-ins within this many minutes of the start are not late">
              <input type="number" min={0} max={120} className="input" value={form.graceMinutes} onChange={(e) => setForm({ ...form, graceMinutes: Number(e.target.value) })} />
            </Field>
            <Field label="Break minutes" hint="Subtracted from the shift length; OT starts after the remaining hours">
              <input type="number" min={0} max={240} className="input" value={form.breakMinutes} onChange={(e) => setForm({ ...form, breakMinutes: Number(e.target.value) })} />
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.isNightShift} onChange={(e) => setForm({ ...form, isNightShift: e.target.checked })} />
            Night shift (earns the night OT premium)
          </label>
          <Field label="Working days per week">
            <input type="number" min={1} max={7} className="input" value={form.workingDays} onChange={(e) => setForm({ ...form, workingDays: Number(e.target.value) })} />
          </Field>
          {editId && <p className="text-[11px] text-slate-500">Timings of a shift already worked in a processed payroll month cannot change; create a new shift instead.</p>}
          {createMsg && <p className="text-xs text-red-600">{createMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setCreateOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={createShift} disabled={!form.name || !form.code}>{editId ? "Save" : "Create"}</button>
          </div>
        </div>
      </Modal>

      {/* Assign modal */}
      <Modal open={assignOpen} onClose={() => setAssignOpen(false)} title="Assign shift to employee">
        <div className="space-y-3">
          <Field label="Employee">
            <select className="input" value={assignForm.employeeId} onChange={(e) => setAssignForm({ ...assignForm, employeeId: e.target.value })}>
              <option value="">Select employee</option>
              {employees.map((e) => (
                <option key={e.id} value={e.id}>{e.firstName} {e.lastName} ({e.employeeCode})</option>
              ))}
            </select>
          </Field>
          <Field label="Shift">
            <select className="input" value={assignForm.shiftTypeId} onChange={(e) => setAssignForm({ ...assignForm, shiftTypeId: e.target.value })}>
              <option value="">Select shift</option>
              {shiftTypes.map((s) => (
                <option key={s.id} value={s.id}>{s.name} ({s.startTime}–{s.endTime})</option>
              ))}
            </select>
          </Field>
          <Field label="From date">
            <input type="date" className="input" value={assignForm.startDate} onChange={(e) => setAssignForm({ ...assignForm, startDate: e.target.value })} />
          </Field>
          {assignMsg && <p className="text-xs text-red-600">{assignMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setAssignOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={assignShift} disabled={!assignForm.employeeId || !assignForm.shiftTypeId}>Assign</button>
          </div>
        </div>
      </Modal>

      {/* Edit upcoming assignment */}
      <Modal open={!!editAssignment} onClose={() => setEditAssignment(null)} title="Edit upcoming assignment">
        {editAssignment && (
          <div className="space-y-3">
            <p className="text-sm text-slate-600">{editAssignment.label}</p>
            <Field label="Shift">
              <select className="input" value={editAssignment.shiftTypeId} onChange={(e) => setEditAssignment({ ...editAssignment, shiftTypeId: e.target.value })}>
                {shiftTypes.map((s) => (
                  <option key={s.id} value={s.id}>{s.name} ({s.startTime}–{s.endTime})</option>
                ))}
              </select>
            </Field>
            <Field label="From date">
              <input type="date" className="input" min={today} value={editAssignment.startDate} onChange={(e) => setEditAssignment({ ...editAssignment, startDate: e.target.value })} />
            </Field>
            {editMsg && <p className="text-xs text-red-600">{editMsg}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setEditAssignment(null)}>Cancel</button>
              <button className="btn-primary" onClick={saveAssignment}>Save</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
