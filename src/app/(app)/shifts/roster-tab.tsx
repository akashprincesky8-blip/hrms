"use client";

import { useCallback, useEffect, useState } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { api, post } from "@/lib/client";
import { Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { cn } from "@/lib/utils";
import { dayLabel, errorText, isoDate, shiftIso, SOURCE_LABEL, weekdayShort, type DayCell, type Option, type ShiftOption } from "./shared";

interface RosterRow {
  employee: { id: string; firstName: string; lastName: string; employeeCode: string; location: { name: string } | null; department: { name: string } | null };
  days: DayCell[];
}
interface RosterData { from: string; to: string; dates: string[]; rows: RosterRow[]; canManage: boolean; page: number; totalPages: number; total: number }

/** One grid cell: shift code on its colour, or week-off / holiday / leave. */
export function Cell({ day }: { day: DayCell }) {
  const title = [
    day.shift ? `${day.shift.name} (${SOURCE_LABEL[day.source]})` : null,
    day.holiday ? `${day.holiday.scope === "PLANT" ? "Plant holiday" : "Holiday"}: ${day.holiday.name}` : null,
    day.weekOff ? "Week-off" : null,
    day.leave ? `Leave: ${day.leave.name}${day.leave.halfDay ? " (half day)" : ""}` : null,
  ].filter(Boolean).join(" · ");
  if (day.status === "HOLIDAY") return <span title={title} className="inline-block min-w-[2.25rem] rounded bg-red-50 px-1.5 py-0.5 text-[11px] font-semibold text-red-700">{day.holiday?.scope === "PLANT" ? "PH" : "H"}</span>;
  if (day.status === "WEEK_OFF") return <span title={title} className="inline-block min-w-[2.25rem] rounded bg-slate-100 px-1.5 py-0.5 text-[11px] font-semibold text-slate-500">WO</span>;
  if (day.status === "LEAVE") return <span title={title} className="inline-block min-w-[2.25rem] rounded bg-sky-100 px-1.5 py-0.5 text-[11px] font-semibold text-sky-700">{day.leave?.code}</span>;
  if (!day.shift) return <span className="text-slate-300">–</span>;
  return (
    <span title={title} className={cn("inline-block min-w-[2.25rem] rounded px-1.5 py-0.5 text-[11px] font-semibold text-white", day.source === "ROTATION" && "ring-1 ring-inset ring-white/60")} style={{ backgroundColor: day.shift.color || "#4F46E5" }}>
      {day.shift.code}
    </span>
  );
}

export default function RosterTab({ shiftTypes }: { shiftTypes: ShiftOption[] }) {
  const [view, setView] = useState<"week" | "month">("week");
  // Weeks start on Monday.
  const [anchor, setAnchor] = useState(() => { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return isoDate(d); });
  const [locationId, setLocationId] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [page, setPage] = useState(1);
  const [data, setData] = useState<RosterData | null>(null);
  const [locations, setLocations] = useState<Option[]>([]);
  const [departments, setDepartments] = useState<Option[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkOpen, setBulkOpen] = useState(false);
  const [bulk, setBulk] = useState({ shiftTypeId: "", startDate: "", endDate: "" });
  const [bulkMsg, setBulkMsg] = useState<string | null>(null);

  useEffect(() => {
    void api<{ locations: Option[] }>("/api/locations").then((r) => setLocations(r.locations)).catch(() => undefined);
    void api<{ departments: Option[] }>("/api/departments").then((r) => setDepartments(r.departments)).catch(() => undefined);
  }, []);

  const load = useCallback(async () => {
    try {
      const params = new URLSearchParams({ view, page: String(page), from: anchor });
      if (locationId) params.set("locationId", locationId);
      if (departmentId) params.set("departmentId", departmentId);
      setData(await api<RosterData>(`/api/shifts/roster?${params}`));
      setError(null);
    } catch (e) {
      setError(errorText(e));
    }
  }, [view, anchor, locationId, departmentId, page]);

  useEffect(() => { void load(); }, [load]);

  function move(direction: 1 | -1) {
    if (!data) return;
    if (view === "week") setAnchor(shiftIso(data.from, 7 * direction));
    else {
      const d = new Date(`${data.from}T00:00:00Z`);
      d.setUTCMonth(d.getUTCMonth() + direction);
      setAnchor(d.toISOString().slice(0, 10));
    }
  }

  function toggle(id: string) {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }

  async function saveBulk() {
    setBulkMsg(null);
    try {
      const result = await post<{ assignments: unknown[]; replaced: number }>("/api/shifts/roster", { employeeIds: [...selected], ...bulk });
      setBulkOpen(false);
      setSelected(new Set());
      toast.success(`Assigned to ${result.assignments.length} employee${result.assignments.length === 1 ? "" : "s"}${result.replaced ? ` (replaced ${result.replaced} earlier entr${result.replaced === 1 ? "y" : "ies"})` : ""}`);
      await load();
    } catch (e) {
      setBulkMsg(errorText(e));
    }
  }

  if (!data && !error) return <Spinner />;
  const rows = data?.rows ?? [];
  const canManage = !!data?.canManage;
  const allSelected = rows.length > 0 && rows.every((r) => selected.has(r.employee.id));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex gap-1 rounded-lg bg-slate-100 p-1" role="tablist" aria-label="Roster period">
          {(["week", "month"] as const).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => { setView(v); setPage(1); }} className={cn("rounded-md px-3 py-1 text-sm", view === v ? "bg-white font-medium text-slate-800 shadow-sm" : "text-slate-500")}>{v === "week" ? "Week" : "Month"}</button>
          ))}
        </div>
        <button className="btn-secondary" aria-label="Previous" onClick={() => move(-1)}><ChevronLeft size={15} /></button>
        <input type="date" className="input w-auto" value={anchor} onChange={(e) => e.target.value && setAnchor(e.target.value)} aria-label="Starting date" />
        <button className="btn-secondary" aria-label="Next" onClick={() => move(1)}><ChevronRight size={15} /></button>
        <select className="input w-auto" value={locationId} onChange={(e) => { setLocationId(e.target.value); setPage(1); }} aria-label="Plant">
          <option value="">All plants</option>
          {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        <select className="input w-auto" value={departmentId} onChange={(e) => { setDepartmentId(e.target.value); setPage(1); }} aria-label="Department">
          <option value="">All departments</option>
          {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
        {canManage && (
          <button className="btn-primary ml-auto" disabled={!selected.size} onClick={() => { setBulkMsg(null); setBulk({ shiftTypeId: "", startDate: data?.from ?? anchor, endDate: data?.to ?? anchor }); setBulkOpen(true); }}>
            Assign shift to {selected.size || "selected"}
          </button>
        )}
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      <Card title={data ? `${dayLabel(data.from)} – ${dayLabel(data.to)}` : "Roster"} subtitle="WO week-off · H holiday · PH plant holiday · leave code on approved leave · outlined = from a rotation">
        {rows.length === 0 ? (
          <EmptyState title="No employees to show" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-center">
              <thead className="border-b border-slate-100">
                <tr>
                  {canManage && (
                    <th className="th w-8"><input type="checkbox" aria-label="Select all" checked={allSelected} onChange={() => setSelected(allSelected ? new Set() : new Set(rows.map((r) => r.employee.id)))} /></th>
                  )}
                  <th className="th sticky left-0 bg-white text-left">Employee</th>
                  {data!.dates.map((date) => (
                    <th key={date} className="th whitespace-nowrap px-1 text-center"><div className="text-[10px] uppercase text-slate-400">{weekdayShort(date)}</div>{date.slice(8)}</th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {rows.map((row) => (
                  <tr key={row.employee.id} className="hover:bg-slate-50/60">
                    {canManage && <td className="td"><input type="checkbox" aria-label={`Select ${row.employee.firstName}`} checked={selected.has(row.employee.id)} onChange={() => toggle(row.employee.id)} /></td>}
                    <td className="td sticky left-0 whitespace-nowrap bg-white text-left">
                      <span className="font-medium">{row.employee.firstName} {row.employee.lastName}</span>
                      <span className="ml-1 text-xs text-slate-400">{row.employee.employeeCode}</span>
                      {row.employee.location && <div className="text-[11px] text-slate-400">{row.employee.location.name}</div>}
                    </td>
                    {row.days.map((day) => <td key={day.date} className="px-1 py-1.5"><Cell day={day} /></td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && data.totalPages > 1 && (
          <div className="mt-3 flex items-center justify-end gap-2 text-sm">
            <button className="btn-secondary" disabled={page <= 1} onClick={() => setPage(page - 1)}>Previous</button>
            <span className="text-slate-500">Page {data.page} of {data.totalPages}</span>
            <button className="btn-secondary" disabled={page >= data.totalPages} onClick={() => setPage(page + 1)}>Next</button>
          </div>
        )}
      </Card>

      <Modal open={bulkOpen} onClose={() => setBulkOpen(false)} title={`Assign a shift to ${selected.size} employee${selected.size === 1 ? "" : "s"}`}>
        <div className="space-y-3">
          <Field label="Shift">
            <select className="input" value={bulk.shiftTypeId} onChange={(e) => setBulk({ ...bulk, shiftTypeId: e.target.value })}>
              <option value="">Select shift</option>
              {shiftTypes.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.startTime}–{s.endTime})</option>)}
            </select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="From"><input type="date" className="input" value={bulk.startDate} onChange={(e) => setBulk({ ...bulk, startDate: e.target.value })} /></Field>
            <Field label="To"><input type="date" className="input" value={bulk.endDate} onChange={(e) => setBulk({ ...bulk, endDate: e.target.value })} /></Field>
          </div>
          <p className="text-[11px] text-slate-500">The shift applies only for these dates and overrides rotations; afterwards each employee returns to their usual shift. Dates already in a processed payroll month cannot change.</p>
          {bulkMsg && <p className="text-xs text-red-600">{bulkMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setBulkOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={saveBulk} disabled={!bulk.shiftTypeId || !bulk.startDate || !bulk.endDate}>Assign</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
