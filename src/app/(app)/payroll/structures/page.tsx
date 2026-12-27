"use client";

import { useCallback, useEffect, useState } from "react";
import { Layers, Pencil, Plus, Search, Star, Trash2, UserCog, X } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/utils";

type ComponentType = "EARNING" | "DEDUCTION";
type CalcType = "FIXED" | "PERCENT_OF_BASIC";
interface StructureComponent { code: string; name: string; type: ComponentType; calcType: CalcType; value: number }
interface Structure {
  id: string; name: string; description: string | null; currency: string; isDefault: boolean; isActive: boolean;
  updatedAt: string; components: StructureComponent[]; employeeCount: number;
}
interface StructuresView { structures: Structure[]; viewer: { canEdit: boolean } }
interface Assignment {
  id: string; employeeCode: string; name: string; dateOfJoining: string; designation: string | null; location: string | null;
  structureId: string | null; structureName: string | null; effectiveFrom: string | null; basic: number | null;
  /** A structure change waiting for an earlier month's payroll. */
  scheduled?: { effectiveFrom: string; structureName: string | null } | null;
}
interface AssignView { employees: Assignment[]; total: number; viewer: { showPay: boolean } }

interface Draft { id: string | null; name: string; description: string; currency: string; isDefault: boolean; components: (Omit<StructureComponent, "value"> & { value: string })[] }

const emptyRow = () => ({ code: "", name: "", type: "EARNING" as ComponentType, calcType: "FIXED" as CalcType, value: "" });

function firstOfMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-01`;
}

export default function SalaryStructuresPage() {
  const [view, setView] = useState<StructuresView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const [q, setQ] = useState("");
  const [filterStructure, setFilterStructure] = useState("");
  const [assignments, setAssignments] = useState<AssignView | null>(null);
  const [assignError, setAssignError] = useState<string | null>(null);
  const [assigning, setAssigning] = useState<Assignment | null>(null);
  const [assignForm, setAssignForm] = useState({ structureId: "", effectiveFrom: firstOfMonth(), basic: "", reason: "" });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setView(await api<StructuresView>("/api/payroll/structures"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      setView(null);
    }
    setLoading(false);
  }, []);

  const loadAssignments = useCallback(async () => {
    try {
      const qs = new URLSearchParams();
      if (q.trim()) qs.set("q", q.trim());
      if (filterStructure === "__none") qs.set("unassigned", "1");
      else if (filterStructure) qs.set("structureId", filterStructure);
      setAssignments(await api<AssignView>(`/api/payroll/structures/assign?${qs}`));
      setAssignError(null);
    } catch (e) {
      setAssignError(e instanceof Error ? e.message : "Failed to load");
      setAssignments(null);
    }
  }, [q, filterStructure]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const timer = setTimeout(() => void loadAssignments(), 250);
    return () => clearTimeout(timer);
  }, [loadAssignments]);

  const canEdit = !!view?.viewer.canEdit;
  const active = view?.structures.filter((s) => s.isActive) ?? [];

  function openCreate() {
    setDraft({ id: null, name: "", description: "", currency: "INR", isDefault: false, components: [emptyRow()] });
    setActionError(null);
  }
  function openEdit(s: Structure) {
    setDraft({ id: s.id, name: s.name, description: s.description ?? "", currency: s.currency, isDefault: s.isDefault,
      components: s.components.map((c) => ({ ...c, value: String(c.value) })) });
    setActionError(null);
  }
  function setRow(index: number, change: Partial<Draft["components"][number]>) {
    setDraft((d) => d && { ...d, components: d.components.map((row, i) => (i === index ? { ...row, ...change } : row)) });
  }

  async function save() {
    if (!draft) return;
    setBusy(true);
    setActionError(null);
    const components = draft.components
      .filter((c) => c.code.trim() || c.name.trim() || c.value.trim())
      .map((c) => ({ code: c.code.trim().toUpperCase(), name: c.name.trim(), type: c.type, calcType: c.calcType, value: Number(c.value) }));
    if (components.some((c) => !Number.isFinite(c.value))) {
      setActionError("Every component needs a numeric value");
      setBusy(false);
      return;
    }
    const body = { name: draft.name.trim(), description: draft.description.trim() || null, currency: draft.currency.trim() || "INR", components };
    try {
      if (draft.id) await patch("/api/payroll/structures", { id: draft.id, ...body });
      else await post("/api/payroll/structures", { ...body, isDefault: draft.isDefault });
      toast.success(draft.id ? "Structure updated" : "Structure created");
      setDraft(null);
      await load();
      void loadAssignments();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Save failed");
    }
    setBusy(false);
  }

  async function quick(s: Structure, change: { isDefault?: true; isActive?: boolean }, message: string) {
    try {
      await patch("/api/payroll/structures", { id: s.id, ...change });
      toast.success(message);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Update failed");
    }
  }

  async function remove(s: Structure) {
    if (!window.confirm(`Delete ${s.name}? This cannot be undone.`)) return;
    try {
      await del(`/api/payroll/structures?id=${encodeURIComponent(s.id)}`);
      toast.success("Structure deleted");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Delete failed");
    }
  }

  function openAssign(employee: Assignment) {
    setAssigning(employee);
    setAssignForm({ structureId: employee.structureId && active.some((s) => s.id === employee.structureId) ? employee.structureId : active.find((s) => s.isDefault)?.id ?? active[0]?.id ?? "", effectiveFrom: firstOfMonth(), basic: "", reason: "" });
    setActionError(null);
  }

  async function assign() {
    if (!assigning) return;
    setBusy(true);
    setActionError(null);
    try {
      const result = await post<{ scheduled: { effectiveFrom: string; waitsFor: string; structureName: string } | null }>("/api/payroll/structures/assign", {
        employeeId: assigning.id, structureId: assignForm.structureId, effectiveFrom: assignForm.effectiveFrom,
        basic: assignForm.basic.trim() ? Number(assignForm.basic) : null, reason: assignForm.reason.trim() || null,
      });
      toast.success(result.scheduled
        ? `Scheduled: ${result.scheduled.structureName} from ${fmtDate(result.scheduled.effectiveFrom)}. ${result.scheduled.waitsFor} is still paid on the current structure; the change applies once ${result.scheduled.waitsFor} payroll is calculated.`
        : "Salary structure assigned");
      setAssigning(null);
      await Promise.all([load(), loadAssignments()]);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Assignment failed");
    }
    setBusy(false);
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><Layers size={18} /> Salary structures</h1>
          <p className="text-sm text-slate-500">Earning and deduction components applied on top of each employee&apos;s basic</p>
        </div>
        {canEdit && <button className="btn-primary" onClick={openCreate}><Plus size={15} /> New structure</button>}
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {loading && !view && <Spinner />}

      {view && (
        <Card title="Structures" subtitle="A structure in use cannot be deleted, only deactivated. Inactive structures stay on their employees but cannot be assigned again.">
          {view.structures.length === 0 ? (
            <EmptyState title="No salary structures yet" hint={canEdit ? "Create one; the first structure becomes the company default" : undefined} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr><th className="py-2 pr-3">Name</th><th className="py-2 pr-3">Components</th><th className="py-2 pr-3">Employees</th><th className="py-2 pr-3">Updated</th><th className="py-2" /></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {view.structures.map((s) => (
                    <tr key={s.id} className={s.isActive ? undefined : "text-slate-400"}>
                      <td className="py-2 pr-3">
                        <p className="font-medium text-slate-800">{s.name} <span className="text-xs text-slate-400">{s.currency}</span></p>
                        <div className="mt-0.5 flex flex-wrap gap-1">
                          {s.isDefault && <Badge tone="brand">Default</Badge>}
                          {!s.isActive && <Badge>Inactive</Badge>}
                        </div>
                        {s.description && <p className="text-xs text-slate-500">{s.description}</p>}
                      </td>
                      <td className="py-2 pr-3 text-xs text-slate-600">
                        {s.components.length === 0 ? "Basic only" : s.components.map((c) => `${c.code} ${c.calcType === "FIXED" ? fmtMoney(c.value, s.currency) : `${c.value}%`}${c.type === "DEDUCTION" ? " (ded.)" : ""}`).join(" · ")}
                      </td>
                      <td className="py-2 pr-3">{s.employeeCount}</td>
                      <td className="py-2 pr-3 text-xs">{fmtDate(s.updatedAt)}</td>
                      <td className="py-2 text-right">
                        {canEdit && (
                          <div className="flex flex-wrap justify-end gap-1">
                            <button className="btn-secondary" onClick={() => openEdit(s)}><Pencil size={14} /> Edit</button>
                            {s.isActive && !s.isDefault && <button className="btn-secondary" onClick={() => quick(s, { isDefault: true }, `${s.name} is now the default`)}><Star size={14} /> Make default</button>}
                            {s.isActive && !s.isDefault && <button className="btn-secondary" onClick={() => quick(s, { isActive: false }, "Structure deactivated")}>Deactivate</button>}
                            {!s.isActive && <button className="btn-secondary" onClick={() => quick(s, { isActive: true }, "Structure reactivated")}>Reactivate</button>}
                            {s.employeeCount === 0 && !s.isDefault && <button className="btn-secondary" onClick={() => remove(s)} aria-label={`Delete ${s.name}`}><Trash2 size={14} /></button>}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <Card title="Assignments" subtitle="Which structure each employee is paid on">
        <div className="mb-3 flex flex-wrap items-end gap-2">
          <Field label="Search">
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input className="input pl-8" aria-label="Search employees by name or code" value={q} placeholder="Name or code" onChange={(e) => setQ(e.target.value)} />
            </div>
          </Field>
          <Field label="Structure">
            <select className="input" aria-label="Filter by salary structure" value={filterStructure} onChange={(e) => setFilterStructure(e.target.value)}>
              <option value="">All</option>
              <option value="__none">No structure</option>
              {view?.structures.map((s) => <option key={s.id} value={s.id}>{s.name}{s.isActive ? "" : " (inactive)"}</option>)}
            </select>
          </Field>
        </div>
        {assignError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{assignError}</p>}
        {!assignments && !assignError && <Spinner />}
        {assignments && (assignments.employees.length === 0 ? <EmptyState title="No employees match" /> : (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr>
                    <th className="py-2 pr-3">Employee</th><th className="py-2 pr-3">Structure</th><th className="py-2 pr-3">Effective from</th>
                    {assignments.viewer.showPay && <th className="py-2 pr-3">Basic</th>}<th className="py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {assignments.employees.map((e) => (
                    <tr key={e.id}>
                      <td className="py-2 pr-3">{e.name} <span className="text-xs text-slate-400">{e.employeeCode}</span>
                        <p className="text-xs text-slate-500">{[e.designation, e.location].filter(Boolean).join(" · ") || "—"}</p></td>
                      <td className="py-2 pr-3">{e.structureName ?? <Badge tone="amber">None</Badge>}{e.scheduled && <p className="text-xs text-amber-700">Scheduled: {e.scheduled.structureName ?? "new structure"} from {fmtDate(e.scheduled.effectiveFrom)}</p>}</td>
                      <td className="py-2 pr-3">{e.effectiveFrom ? fmtDate(e.effectiveFrom) : "—"}</td>
                      {assignments.viewer.showPay && <td className="py-2 pr-3">{e.basic != null ? fmtMoney(e.basic) : "—"}</td>}
                      <td className="py-2 text-right"><button className="btn-secondary" disabled={!active.length} onClick={() => openAssign(e)}><UserCog size={14} /> Assign</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {assignments.total > assignments.employees.length && <p className="mt-2 text-xs text-slate-500">Showing {assignments.employees.length} of {assignments.total}; search to narrow down.</p>}
          </>
        ))}
      </Card>

      <Modal wide open={!!draft} onClose={() => !busy && setDraft(null)} title={draft?.id ? `Edit ${draft.name || "structure"}` : "New salary structure"}>
        {draft && (
          <div className="space-y-3 text-sm">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Name"><input className="input" value={draft.name} maxLength={80} onChange={(e) => setDraft({ ...draft, name: e.target.value })} /></Field>
              <Field label="Currency"><input className="input" value={draft.currency} maxLength={3} onChange={(e) => setDraft({ ...draft, currency: e.target.value.toUpperCase() })} /></Field>
              {!draft.id && (
                <label className="flex items-end gap-2 pb-2 text-xs text-slate-600">
                  <input type="checkbox" checked={draft.isDefault} onChange={(e) => setDraft({ ...draft, isDefault: e.target.checked })} /> Company default
                </label>
              )}
            </div>
            <Field label="Description (optional)"><input className="input" value={draft.description} maxLength={500} onChange={(e) => setDraft({ ...draft, description: e.target.value })} /></Field>
            <div>
              <p className="mb-1 text-xs font-medium text-slate-600">Components</p>
              <p className="mb-2 text-[11px] text-slate-400">Basic comes from each employee&apos;s salary, so do not add a BASIC component. Percent of basic must be 0–100. Payroll codes (PF, ESI, PT, TDS, LOP, OT_PAY, …) are added by payroll itself.</p>
              <div className="space-y-2">
                {draft.components.map((row, i) => (
                  <div key={i} className="grid grid-cols-12 gap-2">
                    <input className="input col-span-2" placeholder="Code" aria-label="Code" value={row.code} maxLength={20} onChange={(e) => setRow(i, { code: e.target.value.toUpperCase() })} />
                    <input className="input col-span-3" placeholder="Name" aria-label="Name" value={row.name} maxLength={80} onChange={(e) => setRow(i, { name: e.target.value })} />
                    <select className="input col-span-2" aria-label="Type" value={row.type} onChange={(e) => setRow(i, { type: e.target.value as ComponentType })}>
                      <option value="EARNING">Earning</option><option value="DEDUCTION">Deduction</option>
                    </select>
                    <select className="input col-span-2" aria-label="Calculation" value={row.calcType} onChange={(e) => setRow(i, { calcType: e.target.value as CalcType })}>
                      <option value="FIXED">Fixed amount</option><option value="PERCENT_OF_BASIC">% of basic</option>
                    </select>
                    <input className="input col-span-2" type="number" min={0} max={row.calcType === "PERCENT_OF_BASIC" ? 100 : undefined} step="0.01" placeholder={row.calcType === "FIXED" ? "Amount" : "%"} aria-label="Value" value={row.value} onChange={(e) => setRow(i, { value: e.target.value })} />
                    <button type="button" className="col-span-1 rounded text-slate-400 hover:bg-slate-100 hover:text-red-600" aria-label="Remove component"
                      onClick={() => setDraft({ ...draft, components: draft.components.filter((_, j) => j !== i) })}><X size={14} className="mx-auto" /></button>
                  </div>
                ))}
              </div>
              <button type="button" className="btn-secondary mt-2" onClick={() => setDraft({ ...draft, components: [...draft.components, emptyRow()] })}><Plus size={14} /> Add component</button>
            </div>
            {draft.id && (view?.structures.find((s) => s.id === draft.id)?.employeeCount ?? 0) > 0 && (
              <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">Employees are on this structure: changed components apply to every payroll calculated from now on.</p>
            )}
            {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setDraft(null)} disabled={busy}>Cancel</button>
              <button className="btn-primary" onClick={save} disabled={busy || draft.name.trim().length < 2}>{busy ? "Saving..." : "Save"}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!assigning} onClose={() => !busy && setAssigning(null)} title={`Assign structure · ${assigning?.name ?? ""}`}>
        {assigning && (
          <div className="space-y-3 text-sm text-slate-600">
            <p>Currently: {assigning.structureName ?? "no structure"}{assigning.effectiveFrom ? ` since ${fmtDate(assigning.effectiveFrom)}` : ""}. Joined {fmtDate(assigning.dateOfJoining)}.</p>
            <Field label="Structure">
              <select className="input" value={assignForm.structureId} onChange={(e) => setAssignForm({ ...assignForm, structureId: e.target.value })}>
                {active.map((s) => <option key={s.id} value={s.id}>{s.name}{s.isDefault ? " (default)" : ""}</option>)}
              </select>
            </Field>
            <Field label="Effective from" hint="The joining date or the 1st of a month, not in the future, and not inside a processed payroll month">
              <input className="input" type="date" value={assignForm.effectiveFrom} onChange={(e) => setAssignForm({ ...assignForm, effectiveFrom: e.target.value })} />
            </Field>
            <Field label="New monthly basic (optional)" hint={assigning.basic != null ? `Leave blank to keep ${fmtMoney(assigning.basic)}` : "Leave blank to keep the current basic"}>
              <input className="input" type="number" min={0} step="0.01" value={assignForm.basic} onChange={(e) => setAssignForm({ ...assignForm, basic: e.target.value })} />
            </Field>
            <Field label="Reason (optional)">
              <textarea className="input min-h-[60px]" value={assignForm.reason} maxLength={500} onChange={(e) => setAssignForm({ ...assignForm, reason: e.target.value })} />
            </Field>
            {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setAssigning(null)} disabled={busy}>Cancel</button>
              <button className="btn-primary" onClick={assign} disabled={busy || !assignForm.structureId || !assignForm.effectiveFrom}>{busy ? "Working..." : "Assign"}</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
