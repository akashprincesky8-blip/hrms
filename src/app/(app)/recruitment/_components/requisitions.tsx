"use client";

import { useState } from "react";
import Link from "next/link";
import { Ban, FolderPlus, Lock, Plus, Send } from "lucide-react";
import { post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, toast } from "@/components/ui";
import { fmtDate, fmtMoney } from "@/lib/utils";
import { EMPLOYMENT_TYPES, ErrorNote, Pills, REQUISITION_TONE, type Option, type Viewer } from "./shared";

export interface Requisition {
  id: string; title: string; status: string; statusLabel: string; reason: string; reasonLabel: string; reasonNote: string;
  headcount: number; filledCount: number; remaining: number; free: number; employmentType: string; neededBy: string | null; createdAt: string;
  department: string | null; designation: string | null; location: string | null;
  replaces: { id: string; employeeCode: string; name: string } | null;
  budgetMonthlyMin: number | null; budgetMonthlyMax: number | null; requestedBy: string | null; mine: boolean;
  openings: number; openOpenings: number; approval: { id: string; status: string } | null;
  canSubmit: boolean; canCancel: boolean; canClose: boolean; canOpen: boolean;
}
export interface RequisitionsView {
  requisitions: Requisition[];
  options: {
    reasons: { value: string; label: string }[];
    departments: { id: string; name: string; locationId: string | null }[];
    designations: { id: string; title: string }[];
    plants: Option[];
    replaceable: { id: string; employeeCode: string; name: string; exited: boolean; departmentId: string | null; designationId: string | null; locationId: string | null }[];
  };
  viewer: Viewer;
}

const FILTERS = [["", "All"], ["PENDING", "Pending"], ["APPROVED", "Approved"], ["DRAFT", "Drafts"], ["FILLED", "Filled"], ["CLOSED", "Closed"], ["REJECTED", "Rejected"], ["CANCELLED", "Cancelled"]] as const;
type Filter = (typeof FILTERS)[number][0];

const emptyForm = () => ({
  title: "", reason: "", reasonNote: "", replacesEmployeeId: "", locationId: "", departmentId: "", designationId: "",
  employmentType: "PERMANENT", headcount: "1", budgetMonthlyMin: "", budgetMonthlyMax: "", neededBy: "", submit: true,
});

export function RequisitionsTab({ view, reload, onOpenPosition }: { view: RequisitionsView; reload: () => Promise<void>; onOpenPosition: (requisitionId: string) => void }) {
  const [filter, setFilter] = useState<Filter>("");
  const [raising, setRaising] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [acting, setActing] = useState<{ row: Requisition; action: "cancel" | "close" } | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { viewer, options } = view;
  const rows = filter ? view.requisitions.filter((r) => r.status === filter) : view.requisitions;
  const showBudget = viewer.showPay || rows.some((r) => r.mine && r.budgetMonthlyMax != null);
  const departments = options.departments.filter((d) => !d.locationId || !form.locationId || d.locationId === form.locationId);

  function pickReplacement(id: string) {
    const person = options.replaceable.find((e) => e.id === id);
    setForm((f) => ({
      ...f, replacesEmployeeId: id, headcount: "1",
      locationId: person?.locationId ?? f.locationId, departmentId: person?.departmentId ?? f.departmentId, designationId: person?.designationId ?? f.designationId,
    }));
  }

  async function raise() {
    setBusy(true);
    setError(null);
    try {
      const amount = (value: string) => (value.trim() ? Number(value) : null);
      await post("/api/recruitment/requisitions", {
        title: form.title.trim(), reason: form.reason, reasonNote: form.reasonNote.trim(),
        replacesEmployeeId: form.reason === "REPLACEMENT" ? form.replacesEmployeeId || null : null,
        locationId: form.locationId || null, departmentId: form.departmentId || null, designationId: form.designationId || null,
        employmentType: form.employmentType, headcount: Number(form.headcount),
        budgetMonthlyMin: amount(form.budgetMonthlyMin), budgetMonthlyMax: amount(form.budgetMonthlyMax),
        neededBy: form.neededBy || null, submit: form.submit,
      });
      toast.success(form.submit ? "Requisition sent for approval" : "Requisition saved as draft");
      setRaising(false);
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not raise the requisition");
    }
    setBusy(false);
  }

  async function act(row: Requisition, action: "submit" | "cancel" | "close", why?: string) {
    setBusy(true);
    setError(null);
    try {
      await post(`/api/recruitment/requisitions/${encodeURIComponent(row.id)}`, action === "submit" ? { action } : { action, reason: why });
      toast.success(action === "submit" ? "Sent for approval" : action === "close" ? "Requisition closed" : "Requisition cancelled");
      setActing(null);
      await reload();
    } catch (e) {
      const message = e instanceof Error ? e.message : "Action failed";
      if (action === "submit") toast.error(message);
      else setError(message);
    }
    setBusy(false);
  }

  const canSubmitForm = form.title.trim().length >= 3 && !!form.reason && form.reasonNote.trim().length >= 10 && Number(form.headcount) >= 1
    && (form.reason !== "REPLACEMENT" || !!form.replacesEmployeeId) && (!viewer.plantLimited || !!form.locationId);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Pills label="Requisition status" value={filter} onChange={setFilter} options={FILTERS} />
        {viewer.canRaise && <button className="btn-primary" onClick={() => { setForm(emptyForm()); setError(null); setRaising(true); }}><Plus size={15} /> Raise requisition</button>}
      </div>

      <Card title="Manpower requisitions" subtitle={viewer.wide ? undefined : "You see the requisitions you raised"}>
        {rows.length === 0 ? (
          <EmptyState title="No requisitions here" hint={viewer.canRaise ? "Raise a requisition to ask for a new or replacement position" : undefined} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-2 pr-3">Position</th><th className="py-2 pr-3">Where</th><th className="py-2 pr-3">Headcount</th>
                  {showBudget && <th className="py-2 pr-3">Monthly budget</th>}
                  <th className="py-2 pr-3">Status</th><th className="py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {rows.map((row) => (
                  <tr key={row.id} className="align-top">
                    <td className="py-2 pr-3">
                      <p className="font-medium text-slate-800">{row.title}</p>
                      <p className="text-xs text-slate-600">{row.reasonLabel}{row.replaces ? ` of ${row.replaces.name} (${row.replaces.employeeCode})` : ""}</p>
                      <p className="max-w-xs truncate text-xs text-slate-500" title={row.reasonNote}>{row.reasonNote}</p>
                      <p className="text-[11px] text-slate-400">By {row.requestedBy ?? "—"} · {fmtDate(row.createdAt)}{row.neededBy ? ` · needed by ${fmtDate(row.neededBy)}` : ""}</p>
                    </td>
                    <td className="py-2 pr-3 text-xs text-slate-600">
                      <p>{row.location ?? "Any plant"}</p><p>{row.department ?? "—"}</p><p>{row.designation ?? "—"}</p>
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">
                      <p className="font-medium text-slate-800">{row.filledCount} / {row.headcount} filled</p>
                      {row.status === "APPROVED" && <p className="text-xs text-slate-500">{row.free} not yet in an opening</p>}
                      {row.openings > 0 && <p className="text-xs text-slate-500">{row.openOpenings} open of {row.openings} opening{row.openings === 1 ? "" : "s"}</p>}
                    </td>
                    {showBudget && (
                      <td className="py-2 pr-3 whitespace-nowrap text-xs">
                        {row.budgetMonthlyMin != null || row.budgetMonthlyMax != null
                          ? <>{row.budgetMonthlyMin != null ? fmtMoney(row.budgetMonthlyMin) : "—"} – {row.budgetMonthlyMax != null ? fmtMoney(row.budgetMonthlyMax) : "—"}</>
                          : "—"}
                      </td>
                    )}
                    <td className="py-2 pr-3">
                      <Badge tone={REQUISITION_TONE[row.status] ?? "slate"}>{row.statusLabel}</Badge>
                      {row.approval && <p className="mt-0.5"><Link href={`/approvals?id=${encodeURIComponent(row.approval.id)}`} className="text-xs font-medium text-brand-700 hover:underline">Open approval</Link></p>}
                    </td>
                    <td className="py-2 text-right">
                      <div className="flex flex-wrap justify-end gap-1">
                        {row.canSubmit && <button className="btn-secondary" disabled={busy} onClick={() => act(row, "submit")}><Send size={14} /> Submit</button>}
                        {row.canOpen && <button className="btn-secondary" onClick={() => onOpenPosition(row.id)}><FolderPlus size={14} /> Open position</button>}
                        {row.canClose && <button className="btn-secondary" onClick={() => { setActing({ row, action: "close" }); setReason(""); setError(null); }}><Lock size={14} /> Close</button>}
                        {row.canCancel && <button className="btn-secondary" onClick={() => { setActing({ row, action: "cancel" }); setReason(""); setError(null); }}><Ban size={14} /> Cancel</button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Modal wide open={raising} onClose={() => !busy && setRaising(false)} title="Raise a manpower requisition">
        <div className="space-y-3 text-sm text-slate-600">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Position title"><input className="input" value={form.title} maxLength={120} onChange={(e) => setForm({ ...form, title: e.target.value })} placeholder="e.g. CNC operator" /></Field>
            <Field label="Reason">
              <select className="input" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value, ...(e.target.value === "REPLACEMENT" ? { headcount: "1" } : { replacesEmployeeId: "" }) })}>
                <option value="">Choose…</option>
                {options.reasons.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
              </select>
            </Field>
          </div>
          {form.reason === "REPLACEMENT" && (
            <Field label="Employee being replaced" hint="People in your scope who have exited, are leaving or have an open resignation">
              <select className="input" value={form.replacesEmployeeId} onChange={(e) => pickReplacement(e.target.value)}>
                <option value="">Choose…</option>
                {options.replaceable.map((e) => <option key={e.id} value={e.id}>{e.employeeCode} · {e.name}{e.exited ? " (exited)" : " (leaving)"}</option>)}
              </select>
            </Field>
          )}
          <Field label="Why is this position needed? (at least 10 characters)">
            <textarea className="input min-h-[70px]" value={form.reasonNote} maxLength={1000} onChange={(e) => setForm({ ...form, reasonNote: e.target.value })} />
          </Field>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label={viewer.plantLimited ? "Plant" : "Plant (optional)"}>
              <select className="input" value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value, departmentId: "" })}>
                <option value="">{viewer.plantLimited ? "Choose…" : "Any / not specific"}</option>
                {options.plants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </Field>
            <Field label="Department">
              <select className="input" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
                <option value="">—</option>
                {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </Field>
            <Field label="Designation">
              <select className="input" value={form.designationId} onChange={(e) => setForm({ ...form, designationId: e.target.value })}>
                <option value="">—</option>
                {options.designations.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
              </select>
            </Field>
            <Field label="Employment type">
              <select className="input" value={form.employmentType} onChange={(e) => setForm({ ...form, employmentType: e.target.value })}>
                {EMPLOYMENT_TYPES.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            <Field label="Headcount"><input className="input" type="number" min={1} max={500} disabled={form.reason === "REPLACEMENT"} value={form.headcount} onChange={(e) => setForm({ ...form, headcount: e.target.value })} /></Field>
            <Field label="Needed by (optional)"><input className="input" type="date" value={form.neededBy} onChange={(e) => setForm({ ...form, neededBy: e.target.value })} /></Field>
            <Field label="Budget per month, from (optional)"><input className="input" type="number" min={0} step="1" value={form.budgetMonthlyMin} onChange={(e) => setForm({ ...form, budgetMonthlyMin: e.target.value })} /></Field>
            <Field label="Budget per month, up to (optional)" hint="Approval rules may use the yearly cost of this budget"><input className="input" type="number" min={0} step="1" value={form.budgetMonthlyMax} onChange={(e) => setForm({ ...form, budgetMonthlyMax: e.target.value })} /></Field>
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={form.submit} onChange={(e) => setForm({ ...form, submit: e.target.checked })} /> Send for approval now
          </label>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setRaising(false)} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={raise} disabled={busy || !canSubmitForm}>{busy ? "Saving..." : form.submit ? "Send for approval" : "Save draft"}</button>
          </div>
        </div>
      </Modal>

      <Modal open={!!acting} onClose={() => !busy && setActing(null)} title={acting?.action === "close" ? "Close this requisition?" : "Cancel this requisition?"}>
        <div className="space-y-3 text-sm text-slate-600">
          <p>{acting?.action === "close"
            ? `No more hiring against "${acting.row.title}". Its open openings close too.`
            : `"${acting?.row.title}" will be cancelled${acting?.row.status === "PENDING" ? " and its approval withdrawn" : ""}.`}</p>
          <Field label="Reason (at least 5 characters)"><textarea className="input min-h-[70px]" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></Field>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setActing(null)} disabled={busy}>Back</button>
            <button className="btn-primary" onClick={() => acting && act(acting.row, acting.action, reason.trim())} disabled={busy || reason.trim().length < 5}>{busy ? "Working..." : "Confirm"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
