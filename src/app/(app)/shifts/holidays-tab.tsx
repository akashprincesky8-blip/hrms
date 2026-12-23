"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { errorText, type Option } from "./shared";

interface Holiday { id: string; name: string; date: string; isPaid: boolean; scope: "COMPANY" | "PLANT"; locationId: string | null; location: { id: string; name: string } | null }

const emptyForm = { name: "", date: "", isPaid: true, locationId: "" };

/** Company-wide and per-plant holidays. Company-wide ones are also edited in Settings. */
export default function HolidaysTab({ canManage }: { canManage: boolean }) {
  const [year, setYear] = useState(new Date().getFullYear());
  const [locationId, setLocationId] = useState("");
  const [holidays, setHolidays] = useState<Holiday[] | null>(null);
  const [locations, setLocations] = useState<Option[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string | null; form: typeof emptyForm; scope: "COMPANY" | "PLANT" } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<{ holidays: Holiday[] }>(`/api/holidays?year=${year}${locationId ? `&locationId=${encodeURIComponent(locationId)}` : ""}`);
      setHolidays(data.holidays);
      setError(null);
    } catch (e) {
      setError(errorText(e));
      setHolidays([]);
    }
  }, [year, locationId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => { void api<{ locations: Option[] }>("/api/locations").then((r) => setLocations(r.locations)).catch(() => undefined); }, []);

  async function save() {
    if (!editing) return;
    setMsg(null);
    const { form } = editing;
    const body = { name: form.name, date: form.date, isPaid: form.isPaid, ...(form.locationId ? { locationId: form.locationId } : {}) };
    try {
      if (editing.id) await patch("/api/holidays", { id: editing.id, ...body });
      else await post("/api/holidays", body);
      setEditing(null);
      if (Number(form.date.slice(0, 4)) !== year) setYear(Number(form.date.slice(0, 4)));
      else await load();
    } catch (e) {
      setMsg(errorText(e));
    }
  }

  async function remove(h: Holiday) {
    if (!window.confirm(`Delete ${h.name} (${fmtDate(h.date)})?`)) return;
    try { await del(`/api/holidays?id=${h.id}`); await load(); } catch (e) { setError(errorText(e)); }
  }

  if (!holidays) return <Spinner />;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <input type="number" className="input w-28" min={2000} max={2100} value={year} onChange={(e) => setYear(Number(e.target.value) || year)} aria-label="Year" />
        <select className="input w-auto" value={locationId} onChange={(e) => setLocationId(e.target.value)} aria-label="Plant">
          <option value="">All plants</option>
          {locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        {canManage && <button className="btn-primary ml-auto" onClick={() => { setMsg(null); setEditing({ id: null, form: { ...emptyForm, locationId }, scope: locationId ? "PLANT" : "COMPANY" }); }}><Plus size={15} /> Add holiday</button>}
      </div>
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      <Card title={`Holidays ${year}`} subtitle="A plant holiday applies only to employees of that plant; a date that is already a company holiday cannot also be a plant holiday">
        {holidays.length === 0 ? <EmptyState title="No holidays this year" /> : (
          <table className="w-full text-sm">
            <thead className="border-b border-slate-100"><tr><th className="th">Date</th><th className="th">Holiday</th><th className="th">Applies to</th><th className="th">Paid</th>{canManage && <th className="th" />}</tr></thead>
            <tbody className="divide-y divide-slate-50">
              {holidays.map((h) => (
                <tr key={h.id}>
                  <td className="td whitespace-nowrap">{fmtDate(h.date)}</td>
                  <td className="td font-medium">{h.name}</td>
                  <td className="td">{h.scope === "PLANT" ? <Badge tone="blue">{h.location?.name ?? "Plant"}</Badge> : <Badge>Company-wide</Badge>}</td>
                  <td className="td">{h.isPaid ? "Paid" : "Unpaid"}</td>
                  {canManage && (
                    <td className="td whitespace-nowrap text-xs">
                      <button className="mr-3 text-brand-700 underline" onClick={() => { setMsg(null); setEditing({ id: h.id, scope: h.scope, form: { name: h.name, date: h.date.slice(0, 10), isPaid: h.isPaid, locationId: h.locationId ?? "" } }); }}>Edit</button>
                      <button className="text-red-600 underline" onClick={() => void remove(h)}>Delete</button>
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </Card>

      <Modal open={!!editing} onClose={() => setEditing(null)} title={editing?.id ? "Edit holiday" : "Add holiday"}>
        {editing && (
          <div className="space-y-3">
            <Field label="Name"><input className="input" value={editing.form.name} onChange={(e) => setEditing({ ...editing, form: { ...editing.form, name: e.target.value } })} /></Field>
            <Field label="Date"><input type="date" className="input" value={editing.form.date} onChange={(e) => setEditing({ ...editing, form: { ...editing.form, date: e.target.value } })} /></Field>
            <Field label="Applies to" hint={editing.id && editing.scope === "COMPANY" ? "To limit a company holiday to one plant, delete it and add a plant holiday" : undefined}>
              <select className="input" value={editing.form.locationId} disabled={!!editing.id && editing.scope === "COMPANY"} onChange={(e) => setEditing({ ...editing, form: { ...editing.form, locationId: e.target.value } })}>
                {(!editing.id || editing.scope === "COMPANY") && <option value="">Whole company</option>}
                {locations.map((l) => <option key={l.id} value={l.id}>{l.name} only</option>)}
              </select>
            </Field>
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={editing.form.isPaid} onChange={(e) => setEditing({ ...editing, form: { ...editing.form, isPaid: e.target.checked } })} /> Paid holiday
            </label>
            {msg && <p className="text-xs text-red-600">{msg}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setEditing(null)}>Cancel</button>
              <button className="btn-primary" onClick={save} disabled={!editing.form.name.trim() || !editing.form.date}>{editing.id ? "Save" : "Add"}</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
