"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Plus, Search, TrendingUp, Undo2, X } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { cn, fmtDate, fmtMoney } from "@/lib/utils";

type Status = "PENDING" | "APPROVED" | "APPLIED" | "REJECTED" | "CANCELLED";
interface Increment {
  id: string; kind: string; kindLabel: string; status: Status; effectiveFrom: string; createdAt: string; appliedAt: string | null;
  employee: { id: string; employeeCode: string; name: string; designation: string | null };
  oldBasic: number | null; newBasic: number | null; percent: number | null;
  newStructure: string | null; oldStructure: string | null; newDesignation: string | null;
  reason: string | null; sourceRef: string | null; mine: boolean;
  approval: { id: string; status: string; currentLevel: number } | null;
  canCancel: boolean; canWithdraw: boolean;
}
interface IncrementsView {
  increments: Increment[];
  employees: { id: string; employeeCode: string; name: string; designationId: string | null; structureId: string | null; basic: number | null }[];
  structures: { id: string; name: string }[];
  designations: { id: string; title: string }[];
  kinds: { value: string; label: string }[];
  viewer: { canPropose: boolean; showPay: boolean; canManage: boolean; role: string };
}

const TABS: { value: "" | Status; label: string }[] = [
  { value: "", label: "All" }, { value: "PENDING", label: "Pending" }, { value: "APPROVED", label: "Approved (scheduled)" },
  { value: "APPLIED", label: "Applied" }, { value: "REJECTED", label: "Rejected" }, { value: "CANCELLED", label: "Cancelled" },
];
const STATUS_TONE: Record<Status, "slate" | "green" | "red" | "amber" | "blue"> = {
  PENDING: "amber", APPROVED: "blue", APPLIED: "green", REJECTED: "red", CANCELLED: "slate",
};
const STATUS_LABEL: Record<Status, string> = { PENDING: "Pending approval", APPROVED: "Approved · scheduled", APPLIED: "Applied", REJECTED: "Rejected", CANCELLED: "Cancelled" };

function nextMonth(): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

const emptyForm = () => ({ employeeId: "", kind: "INCREMENT", month: nextMonth(), mode: "amount" as "amount" | "percent", newBasic: "", percent: "", newStructureId: "", newDesignationId: "", reason: "" });

export default function IncrementsPage() {
  const [status, setStatus] = useState<"" | Status>("");
  const [q, setQ] = useState("");
  const [view, setView] = useState<IncrementsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [proposing, setProposing] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [acting, setActing] = useState<{ row: Increment; action: "cancel" | "withdraw" } | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (status) qs.set("status", status);
      if (q.trim()) qs.set("q", q.trim());
      setView(await api<IncrementsView>(`/api/payroll/increments?${qs}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      setView(null);
    }
    setLoading(false);
  }, [status, q]);

  useEffect(() => {
    const timer = setTimeout(() => void load(), 250);
    return () => clearTimeout(timer);
  }, [load]);

  const showPay = !!view?.viewer.showPay;
  const selected = view?.employees.find((e) => e.id === form.employeeId) ?? null;
  const previewBasic = selected?.basic != null
    ? form.mode === "percent" && form.percent.trim() ? Math.round(selected.basic * (1 + Number(form.percent) / 100) * 100) / 100 : null
    : null;

  function openPropose() {
    setForm(emptyForm());
    setActionError(null);
    setProposing(true);
  }

  async function propose() {
    setBusy(true);
    setActionError(null);
    try {
      await post("/api/payroll/increments", {
        employeeId: form.employeeId, kind: form.kind, effectiveFrom: `${form.month}-01`,
        newBasic: form.mode === "amount" ? Number(form.newBasic) : null,
        percent: form.mode === "percent" ? Number(form.percent) : null,
        newStructureId: form.newStructureId || null, newDesignationId: form.newDesignationId || null, reason: form.reason.trim(),
      });
      toast.success("Proposal sent for approval");
      setProposing(false);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Proposal failed");
    }
    setBusy(false);
  }

  async function act() {
    if (!acting) return;
    setBusy(true);
    setActionError(null);
    try {
      await post(`/api/payroll/increments/${encodeURIComponent(acting.row.id)}`, { action: acting.action, reason: reason.trim() });
      toast.success(acting.action === "cancel" ? "Proposal cancelled" : "Increment withdrawn");
      setActing(null);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Action failed");
    }
    setBusy(false);
  }

  const amountValid = form.mode === "amount" ? Number(form.newBasic) > 0 : form.percent.trim() !== "" && Number.isFinite(Number(form.percent));
  const canSubmit = !!form.employeeId && !!form.month && amountValid && form.reason.trim().length >= 10;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><TrendingUp size={18} /> Increments &amp; promotions</h1>
          <p className="text-sm text-slate-500">Salary revisions go through approval and take effect from the first of a month</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Search">
            <div className="relative">
              <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input className="input pl-8" aria-label="Search employees by name or code" value={q} placeholder="Name or code" onChange={(e) => setQ(e.target.value)} />
            </div>
          </Field>
          {view?.viewer.canPropose && <button className="btn-primary" onClick={openPropose}><Plus size={15} /> Propose</button>}
        </div>
      </div>

      <div className="flex flex-wrap gap-1" role="tablist" aria-label="Status">
        {TABS.map((tab) => (
          <button key={tab.value || "all"} role="tab" aria-selected={status === tab.value} onClick={() => setStatus(tab.value)}
            className={cn("rounded-lg px-3 py-1.5 text-xs font-medium", status === tab.value ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200")}>
            {tab.label}
          </button>
        ))}
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {loading && !view && <Spinner />}

      {view && (
        <Card title="Proposals" subtitle={showPay ? undefined : "You see the proposals you made; pay figures are visible to HR only"}>
          {view.increments.length === 0 ? (
            <EmptyState title="No proposals here" hint={view.viewer.canPropose ? "Use Propose to start an increment or promotion" : undefined} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr>
                    <th className="py-2 pr-3">Employee</th><th className="py-2 pr-3">Change</th><th className="py-2 pr-3">Effective from</th>
                    {showPay && <th className="py-2 pr-3">Basic</th>}
                    <th className="py-2 pr-3">Status</th><th className="py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {view.increments.map((row) => (
                    <tr key={row.id}>
                      <td className="py-2 pr-3">{row.employee.name} <span className="text-xs text-slate-400">{row.employee.employeeCode}</span>
                        <p className="text-xs text-slate-500">{row.employee.designation ?? "—"}</p></td>
                      <td className="py-2 pr-3">
                        <p className="font-medium text-slate-800">{row.kindLabel}</p>
                        {row.newDesignation && <p className="text-xs text-slate-600">Designation → {row.newDesignation}</p>}
                        {row.newStructure && <p className="text-xs text-slate-600">Structure {row.oldStructure ? `${row.oldStructure} ` : ""}→ {row.newStructure}</p>}
                        {row.reason && <p className="max-w-xs truncate text-xs text-slate-500" title={row.reason}>{row.reason}</p>}
                        {row.sourceRef === "structure-assignment" && row.status === "APPROVED" && <p className="max-w-xs text-xs text-amber-700">Structure assignment: applies once the previous month&apos;s payroll is calculated</p>}
                      </td>
                      <td className="py-2 pr-3">{fmtDate(row.effectiveFrom)}</td>
                      {showPay && (
                        <td className="py-2 pr-3 whitespace-nowrap">
                          {row.oldBasic != null && row.newBasic != null ? <>{fmtMoney(row.oldBasic)} → <span className="font-medium text-slate-800">{fmtMoney(row.newBasic)}</span></> : "—"}
                          {row.percent != null && <p className={cn("text-xs", row.percent < 0 ? "text-red-600" : "text-emerald-700")}>{row.percent > 0 ? "+" : ""}{row.percent}%</p>}
                        </td>
                      )}
                      <td className="py-2 pr-3">
                        <Badge tone={STATUS_TONE[row.status]}>{STATUS_LABEL[row.status]}</Badge>
                        {row.approval && <p className="mt-0.5"><Link href={`/approvals?id=${encodeURIComponent(row.approval.id)}`} className="text-xs font-medium text-brand-700 hover:underline">Open approval</Link></p>}
                      </td>
                      <td className="py-2 text-right">
                        <div className="flex flex-wrap justify-end gap-1">
                          {row.canCancel && <button className="btn-secondary" onClick={() => { setActing({ row, action: "cancel" }); setReason(""); setActionError(null); }}><X size={14} /> Cancel</button>}
                          {row.canWithdraw && <button className="btn-secondary" onClick={() => { setActing({ row, action: "withdraw" }); setReason(""); setActionError(null); }}><Undo2 size={14} /> Withdraw</button>}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <Modal wide open={proposing} onClose={() => !busy && setProposing(false)} title="Propose a salary revision">
        {view && (
          <div className="space-y-3 text-sm text-slate-600">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Employee">
                <select className="input" value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })}>
                  <option value="">Choose…</option>
                  {view.employees.map((e) => <option key={e.id} value={e.id}>{e.employeeCode} · {e.name}</option>)}
                </select>
              </Field>
              <Field label="Kind">
                <select className="input" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                  {view.kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
                </select>
              </Field>
              <Field label="Effective from (month)" hint="Takes effect on the 1st; months whose payroll is processed cannot be changed">
                <input className="input" type="month" value={form.month} onChange={(e) => e.target.value && setForm({ ...form, month: e.target.value })} />
              </Field>
              {showPay && selected && <div className="self-end pb-2 text-xs">Current basic: <span className="font-medium text-slate-800">{selected.basic != null ? fmtMoney(selected.basic) : "—"}</span></div>}
            </div>

            <div>
              <div className="mb-2 flex gap-1" role="radiogroup" aria-label="Enter as">
                {(["amount", "percent"] as const).map((mode) => (
                  <button key={mode} type="button" role="radio" aria-checked={form.mode === mode} onClick={() => setForm({ ...form, mode })}
                    className={cn("rounded-lg px-3 py-1.5 text-xs font-medium", form.mode === mode ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200")}>
                    {mode === "amount" ? "New basic" : "Percent"}
                  </button>
                ))}
              </div>
              {form.mode === "amount" ? (
                <Field label="New monthly basic"><input className="input" type="number" min={0} step="0.01" value={form.newBasic} onChange={(e) => setForm({ ...form, newBasic: e.target.value })} /></Field>
              ) : (
                <Field label="Change in percent" hint={previewBasic != null ? `New basic would be ${fmtMoney(previewBasic)}` : "Negative for a reduction (salary correction)"}>
                  <input className="input" type="number" step="0.01" value={form.percent} onChange={(e) => setForm({ ...form, percent: e.target.value })} />
                </Field>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="New structure (optional)">
                <select className="input" value={form.newStructureId} onChange={(e) => setForm({ ...form, newStructureId: e.target.value })}>
                  <option value="">No change</option>
                  {view.structures.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </Field>
              <Field label="New designation (optional)">
                <select className="input" value={form.newDesignationId} onChange={(e) => setForm({ ...form, newDesignationId: e.target.value })}>
                  <option value="">No change</option>
                  {view.designations.map((d) => <option key={d.id} value={d.id}>{d.title}</option>)}
                </select>
              </Field>
            </div>
            <Field label="Reason (at least 10 characters)">
              <textarea className="input min-h-[80px]" value={form.reason} maxLength={1000} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </Field>
            {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setProposing(false)} disabled={busy}>Cancel</button>
              <button className="btn-primary" onClick={propose} disabled={busy || !canSubmit}>{busy ? "Sending..." : "Send for approval"}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!acting} onClose={() => !busy && setActing(null)} title={acting?.action === "cancel" ? "Cancel this proposal?" : "Withdraw this approved increment?"}>
        <div className="space-y-3 text-sm text-slate-600">
          {acting?.action === "cancel"
            ? <p>The approval request for {acting.row.employee.name} is cancelled and nothing changes in their salary.</p>
            : <p>{acting?.row.employee.name}&apos;s revision from {acting ? fmtDate(acting.row.effectiveFrom) : ""} has not taken effect yet. Withdrawing removes it before payroll uses it.</p>}
          <Field label="Reason (at least 5 characters)">
            <textarea className="input min-h-[80px]" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} />
          </Field>
          {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setActing(null)} disabled={busy}>Back</button>
            <button className="btn-primary" onClick={act} disabled={busy || reason.trim().length < 5}>{busy ? "Working..." : "Confirm"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
