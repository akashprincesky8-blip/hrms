"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { categoryLabel, Notice, Table, useSubmit, type Named, type Program } from "./shared";

interface Data { programs: Program[]; skills: { id: string; name: string; targetLevel: number }[]; locations: Named[]; viewer: { canManage: boolean; canEditMaster: boolean } }

export function ProgrammesTab() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [editing, setEditing] = useState<Program | "new" | null>(null);
  const load = useCallback(async () => {
    try { setData(await api<Data>("/api/training/programs")); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  return (
    <div className="space-y-3">
      <Notice error={error} message={message} />
      <Card title="Programmes" subtitle="Validity sets when certificates expire; a skill links the programme to the skill matrix" action={
        data?.viewer.canEditMaster && <button className="btn-primary" onClick={() => setEditing("new")}><Plus size={15} /> New programme</button>
      }>
        {!data ? <Spinner /> : data.programs.length === 0 ? <EmptyState title="No programmes yet" /> : (
          <Table head={["Programme", "Validity", "Skill", "Plant", ...(data.viewer.canManage ? ["Open / nominated / certified"] : []), ""]}>
            {data.programs.map((p) => (
              <tr key={p.id} className="hover:bg-slate-50/60">
                <td className="td">
                  <p className="font-medium">{p.title} {p.isMandatory && <Badge tone="amber">Mandatory</Badge>} {!p.isActive && <Badge>Inactive</Badge>}</p>
                  <p className="text-[11px] text-slate-500">{categoryLabel(p.category)} · {p.durationHrs} h{p.provider ? ` · ${p.provider}` : ""}</p>
                </td>
                <td className="td text-xs">{p.validityMonths ? `${p.validityMonths} months` : "Does not expire"}</td>
                <td className="td text-xs">{p.skill ? `${p.skill.name} (target ${p.skill.targetLevel})` : "—"}</td>
                <td className="td text-xs">{p.location?.name ?? "All plants"}</td>
                {data.viewer.canManage && <td className="td text-xs">{p.counts ? `${p.counts.open} / ${p.counts.nominated} / ${p.counts.certified}` : "—"}</td>}
                <td className="td text-right">{data.viewer.canEditMaster && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setEditing(p)} aria-label={`Edit ${p.title}`}>Edit</button>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      {editing && data && <ProgramDialog program={editing === "new" ? null : editing} data={data} onClose={() => setEditing(null)} onDone={async () => { setEditing(null); setMessage("Programme saved"); await load(); }} />}
    </div>
  );
}

function ProgramDialog({ program, data, onClose, onDone }: { program: Program | null; data: Data; onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({
    title: program?.title ?? "", category: program?.category ?? "GENERAL", description: program?.description ?? "", durationHrs: String(program?.durationHrs ?? 1),
    validityMonths: program?.validityMonths != null ? String(program.validityMonths) : "", skillId: program?.skillId ?? "", provider: program?.provider ?? "",
    locationId: program?.locationId ?? "", isMandatory: program?.isMandatory ?? false, isActive: program?.isActive ?? true,
  });
  const { busy, run, errorView } = useSubmit(onDone);
  const body = {
    title: form.title, category: form.category, description: form.description.trim() || null, durationHrs: Number(form.durationHrs) || 1,
    validityMonths: form.validityMonths === "" ? null : Number(form.validityMonths), skillId: form.skillId || null, provider: form.provider.trim() || null,
    locationId: form.locationId || null, isMandatory: form.isMandatory, isActive: form.isActive,
  };
  const set = (patchValue: Partial<typeof form>) => setForm({ ...form, ...patchValue });
  return (
    <Modal open onClose={onClose} title={program ? `Edit ${program.title}` : "New programme"} wide>
      <div className="space-y-3 text-sm">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Title"><input className="input" value={form.title} maxLength={160} onChange={(e) => set({ title: e.target.value })} /></Field>
          <Field label="Category"><input className="input" value={form.category} maxLength={40} onChange={(e) => set({ category: e.target.value })} /></Field>
          <Field label="Duration (hours)"><input type="number" min={1} className="input" value={form.durationHrs} onChange={(e) => set({ durationHrs: e.target.value })} /></Field>
          <Field label="Validity (months)" hint="Blank: the certificate never expires"><input type="number" min={1} max={240} className="input" value={form.validityMonths} onChange={(e) => set({ validityMonths: e.target.value })} /></Field>
          <Field label="Skill earned" hint="Passing updates the employee's skill level and expiry">
            <select className="input" value={form.skillId} onChange={(e) => set({ skillId: e.target.value })}>
              <option value="">None</option>
              {data.skills.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </Field>
          <Field label="Plant" hint="Blank: every plant">
            <select className="input" value={form.locationId} onChange={(e) => set({ locationId: e.target.value })}>
              <option value="">All plants</option>
              {data.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </Field>
          <Field label="Provider (optional)"><input className="input" value={form.provider} maxLength={160} onChange={(e) => set({ provider: e.target.value })} /></Field>
        </div>
        <Field label="Description (optional)"><textarea className="input min-h-[70px]" value={form.description} maxLength={2000} onChange={(e) => set({ description: e.target.value })} /></Field>
        <div className="flex flex-wrap gap-4">
          <label className="flex items-center gap-2"><input type="checkbox" checked={form.isMandatory} onChange={(e) => set({ isMandatory: e.target.checked })} /> Mandatory (shown in compliance)</label>
          <label className="flex items-center gap-2"><input type="checkbox" checked={form.isActive} onChange={(e) => set({ isActive: e.target.checked })} /> Active</label>
        </div>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || form.title.trim().length < 2} onClick={() => run(() => (program ? patch(`/api/training/programs/${program.id}`, body) : post("/api/training/programs", body)))}>Save</button>
        </div>
      </div>
    </Modal>
  );
}
