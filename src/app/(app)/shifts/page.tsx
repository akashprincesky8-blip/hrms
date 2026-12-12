"use client";

import { useCallback, useEffect, useState } from "react";
import { Moon, Sun, Plus } from "lucide-react";
import { register, post } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState } from "@/components/ui";
import { fmtDate, fmtTime } from "@/lib/utils";

interface ShiftType {
  id: string;
  name: string;
  code: string;
  startTime: string;
  endTime: string;
  graceMinutes: number;
  isNightShift: boolean;
  workingDays: number;
  _count: { assignments: number };
}

interface Assignment {
  id: string;
  startDate: string;
  endDate: string | null;
  employee: { firstName: string; lastName: string; employeeCode: string };
  shiftType: ShiftType;
}

export default function ShiftsPage() {
  const [shiftTypes, setShiftTypes] = useState<ShiftType[]>([]);
  const [assignments, setAssignments] = useState<Assignment[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  const [canManage, setCanManage] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [createOpen, setCreateOpen] = useState(false);
  const [assignOpen, setAssignOpen] = useState(false);
  const [form, setForm] = useState({ name: "", code: "", startTime: "09:00", endTime: "18:00", graceMinutes: 10, breakMinutes: 60, isNightShift: false, workingDays: 6 });
  const [assignForm, setAssignForm] = useState({ employeeId: "", shiftTypeId: "", startDate: fmtDateISO(new Date()) });
  const [employees, setEmployees] = useState<{ id: string; firstName: string; lastName: string; employeeCode: string }[]>([]);
  const [msg, setMsg] = useState<string | null>(null);

  function fmtDateISO(d: Date) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await register<{ shiftTypes: ShiftType[]; assignments: Assignment[]; isApprover: boolean; canManage: boolean }, "assignments">("/api/shifts", "assignments");
      setShiftTypes(data.shiftTypes);
      setAssignments(data.assignments);
      setIsApprover(data.isApprover);
      setCanManage(data.canManage);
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

  async function createShift() {
    setMsg(null);
    try {
      await post("/api/shifts", { action: "create", ...form });
      setCreateOpen(false);
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function assignShift() {
    setMsg(null);
    try {
      await post("/api/shifts", { action: "assign", ...assignForm });
      setAssignOpen(false);
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed");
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
        {canManage && (
          <div className="flex gap-2">
            <button className="btn-secondary" onClick={() => setAssignOpen(true)}>Assign shift</button>
            <button className="btn-primary" onClick={() => setCreateOpen(true)}><Plus size={15} /> New shift</button>
          </div>
        )}
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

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
            <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] text-slate-400">
              <span className="rounded bg-slate-100 px-1.5 py-0.5">grace {s.graceMinutes}m</span>
              <span className="rounded bg-slate-100 px-1.5 py-0.5">{s.workingDays}d/week</span>
              <span className="rounded bg-slate-100 px-1.5 py-0.5">{s._count.assignments} assignments</span>
            </div>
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
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50">
                  {assignments.map((a) => (
                    <tr key={a.id} className="hover:bg-slate-50/60">
                      <td className="td font-medium">{a.employee.firstName} {a.employee.lastName} <span className="text-xs text-slate-400">{a.employee.employeeCode}</span></td>
                      <td className="td"><Badge tone={a.shiftType.isNightShift ? "brand" : "amber"}>{a.shiftType.name}</Badge></td>
                      <td className="td">{fmtDate(a.startDate)}</td>
                      <td className="td">{a.endDate ? fmtDate(a.endDate) : "ongoing"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
      </Card>

      {/* Create shift modal */}
      <Modal open={createOpen} onClose={() => setCreateOpen(false)} title="Create shift type">
        <div className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="Name"><input className="input" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="Night Shift C" /></Field>
            <Field label="Code"><input className="input" value={form.code} onChange={(e) => setForm({ ...form, code: e.target.value })} placeholder="C" /></Field>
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
          {msg && <p className="text-xs text-red-600">{msg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setCreateOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={createShift} disabled={!form.name || !form.code}>Create</button>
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
          {msg && <p className="text-xs text-red-600">{msg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setAssignOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={assignShift} disabled={!assignForm.employeeId || !assignForm.shiftTypeId}>Assign</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
