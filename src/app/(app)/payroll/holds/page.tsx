"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Banknote, PauseCircle, PlayCircle, Plus, X } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate, fmtInstantDate, fmtMoney } from "@/lib/utils";

type Status = "PENDING" | "HELD" | "RELEASE_PENDING" | "RELEASED" | "REJECTED" | "CANCELLED";
interface Hold {
  id: string; month: string; status: Status; statusLabel: string; reason: string; releaseReason: string | null;
  employee: { id: string; employeeCode: string; name: string; location: string | null };
  netPay: number | null; payrollStatus: string | null;
  requestedBy: string | null; createdAt: string; releasedBy: string | null; releasedAt: string | null;
  paymentRef: string | null; paidOn: string | null;
  holdApprovalId: string | null; releaseApprovalId: string | null; mine: boolean;
}
interface HoldsView {
  holds: Hold[];
  employees: { id: string; employeeCode: string; name: string }[];
  statuses: { value: Status; label: string }[];
  viewer: { role: string; admin: boolean };
}

type Pending =
  | { kind: "hold" }
  | { kind: "release"; hold: Hold }
  | { kind: "cancel"; hold: Hold }
  | { kind: "paid"; hold: Hold };

const STATUS_TONE: Record<Status, "slate" | "green" | "red" | "amber" | "blue"> = {
  PENDING: "amber", HELD: "red", RELEASE_PENDING: "amber", RELEASED: "green", REJECTED: "slate", CANCELLED: "slate",
};

function thisMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}
function today(): string {
  const now = new Date();
  return `${thisMonth()}-${String(now.getDate()).padStart(2, "0")}`;
}

export default function SalaryHoldsPage() {
  const [month, setMonth] = useState("");
  const [status, setStatus] = useState("live");
  const [view, setView] = useState<HoldsView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [form, setForm] = useState({ employeeId: "", month: thisMonth(), reason: "", paymentRef: "", paidOn: today() });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (month) qs.set("month", month);
      if (status === "live") qs.set("live", "1");
      else if (status) qs.set("status", status);
      setView(await api<HoldsView>(`/api/payroll/holds?${qs}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      setView(null);
    }
    setLoading(false);
  }, [month, status]);

  useEffect(() => { void load(); }, [load]);

  function open(next: Pending) {
    setPending(next);
    setForm({ employeeId: "", month: month || thisMonth(), reason: "", paymentRef: "", paidOn: today() });
    setActionError(null);
  }

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setActionError(null);
    try {
      if (pending.kind === "hold") await post("/api/payroll/holds", { employeeId: form.employeeId, month: form.month, reason: form.reason.trim() });
      else if (pending.kind === "paid") await post(`/api/payroll/holds/${encodeURIComponent(pending.hold.id)}`, { action: "paid", paymentRef: form.paymentRef.trim(), paidOn: form.paidOn });
      else await post(`/api/payroll/holds/${encodeURIComponent(pending.hold.id)}`, { action: pending.kind, reason: form.reason.trim() });
      toast.success({ hold: "Hold sent for approval", release: "Release sent for approval", cancel: "Request cancelled", paid: "Payment recorded" }[pending.kind]);
      setPending(null);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Action failed");
    }
    setBusy(false);
  }

  const minReason = pending?.kind === "cancel" ? 5 : 10;
  const valid = pending?.kind === "paid"
    ? form.paymentRef.trim().length >= 3 && !!form.paidOn
    : form.reason.trim().length >= minReason && (pending?.kind !== "hold" || (!!form.employeeId && !!form.month));

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><PauseCircle size={18} /> Salary holds</h1>
          <p className="text-sm text-slate-500">Keep a month&apos;s salary out of the bank payment until it is released through approval</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Month">
            <div className="flex gap-1">
              <input className="input" type="month" aria-label="Filter by month" value={month} onChange={(e) => setMonth(e.target.value)} />
              {month && <button className="btn-secondary" aria-label="All months" onClick={() => setMonth("")}><X size={14} /></button>}
            </div>
          </Field>
          <Field label="Status">
            <select className="input" aria-label="Filter by status" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="live">Withheld, waiting or unpaid</option>
              <option value="">All</option>
              {view?.statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </Field>
          <button className="btn-primary" onClick={() => open({ kind: "hold" })}><Plus size={15} /> Hold salary</button>
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {loading && !view && <Spinner />}

      {view && (
        <Card title="Holds" subtitle="A pending, held or release-pending salary is left out of the month's bank batch">
          {view.holds.length === 0 ? <EmptyState title="No salary holds" hint="Nothing matches these filters" /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr>
                    <th className="py-2 pr-3">Employee</th><th className="py-2 pr-3">Month</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Reason</th>
                    <th className="py-2 pr-3">Payslip</th><th className="py-2 pr-3">Requested</th><th className="py-2 pr-3">Released / paid</th><th className="py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {view.holds.map((h) => {
                    const approvalId = h.status === "RELEASE_PENDING" || h.status === "RELEASED" ? h.releaseApprovalId : h.holdApprovalId;
                    const canCancel = (h.status === "PENDING" || h.status === "RELEASE_PENDING") && (h.mine || view.viewer.admin);
                    return (
                      <tr key={h.id}>
                        <td className="py-2 pr-3">{h.employee.name} <span className="text-xs text-slate-400">{h.employee.employeeCode}</span>
                          {h.employee.location && <p className="text-xs text-slate-500">{h.employee.location}</p>}</td>
                        <td className="py-2 pr-3">{h.month}</td>
                        <td className="py-2 pr-3">
                          <Badge tone={STATUS_TONE[h.status]}>{h.statusLabel}</Badge>
                          {approvalId && <p className="mt-0.5"><Link href={`/approvals?id=${encodeURIComponent(approvalId)}`} className="text-xs font-medium text-brand-700 hover:underline">Open approval</Link></p>}
                        </td>
                        <td className="py-2 pr-3 text-xs text-slate-600">
                          <p className="max-w-xs truncate" title={h.reason}>{h.reason}</p>
                          {h.releaseReason && <p className="max-w-xs truncate text-slate-500" title={h.releaseReason}>Release: {h.releaseReason}</p>}
                        </td>
                        <td className="py-2 pr-3 text-xs">
                          {h.netPay != null && <p className="font-medium text-slate-800">{fmtMoney(h.netPay)}</p>}
                          <p className="text-slate-500">{h.payrollStatus ? `Payroll ${h.payrollStatus.toLowerCase()}` : "Payroll not run"}</p>
                        </td>
                        <td className="py-2 pr-3 text-xs text-slate-600">{h.requestedBy ?? "—"}<p className="text-slate-400">{fmtInstantDate(h.createdAt)}</p></td>
                        <td className="py-2 pr-3 text-xs text-slate-600">
                          {h.releasedAt ? <p>{h.releasedBy ?? "—"} · {fmtInstantDate(h.releasedAt)}</p> : "—"}
                          {h.paymentRef && <p className="text-emerald-700">Paid {h.paidOn ? fmtDate(h.paidOn) : ""} · {h.paymentRef}</p>}
                        </td>
                        <td className="py-2 text-right">
                          <div className="flex flex-wrap justify-end gap-1">
                            {h.status === "HELD" && <button className="btn-secondary" onClick={() => open({ kind: "release", hold: h })}><PlayCircle size={14} /> Request release</button>}
                            {canCancel && <button className="btn-secondary" onClick={() => open({ kind: "cancel", hold: h })}><X size={14} /> Cancel request</button>}
                            {h.status === "RELEASED" && !h.paymentRef && <button className="btn-secondary" onClick={() => open({ kind: "paid", hold: h })}><Banknote size={14} /> Record payment</button>}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      <Modal open={!!pending} onClose={() => !busy && setPending(null)} title={
        pending?.kind === "hold" ? "Hold a salary" : pending?.kind === "release" ? "Request release?" : pending?.kind === "cancel" ? "Cancel this request?" : "Record payment"
      }>
        <div className="space-y-3 text-sm text-slate-600">
          {pending?.kind === "hold" && (
            <>
              <p>The hold needs approval. While it waits and once approved, this month&apos;s salary is left out of the bank payment. A month already paid cannot be held.</p>
              <Field label="Employee">
                <select className="input" value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })}>
                  <option value="">Choose…</option>
                  {view?.employees.map((e) => <option key={e.id} value={e.id}>{e.employeeCode} · {e.name}</option>)}
                </select>
              </Field>
              <Field label="Month">
                <input className="input" type="month" value={form.month} onChange={(e) => e.target.value && setForm({ ...form, month: e.target.value })} />
              </Field>
            </>
          )}
          {pending?.kind === "release" && <p>Releasing {pending.hold.employee.name}&apos;s salary for {pending.hold.month} needs approval. Once approved it can be paid.</p>}
          {pending?.kind === "cancel" && <p>{pending.hold.status === "PENDING" ? "The hold request is withdrawn and the salary is paid normally." : "The release request is withdrawn; the salary stays held."}</p>}
          {pending?.kind === "paid" && (
            <>
              <p>Record how {pending.hold.employee.name}&apos;s released salary for {pending.hold.month} was paid outside the month&apos;s bank batch.</p>
              <Field label="Payment reference (UTR / cheque no.)">
                <input className="input" value={form.paymentRef} maxLength={80} onChange={(e) => setForm({ ...form, paymentRef: e.target.value })} />
              </Field>
              <Field label="Paid on">
                <input className="input" type="date" value={form.paidOn} onChange={(e) => setForm({ ...form, paidOn: e.target.value })} />
              </Field>
            </>
          )}
          {pending && pending.kind !== "paid" && (
            <Field label={`Reason (at least ${minReason} characters)`}>
              <textarea className="input min-h-[80px]" value={form.reason} maxLength={1000} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
            </Field>
          )}
          {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setPending(null)} disabled={busy}>Back</button>
            <button className="btn-primary" onClick={confirm} disabled={busy || !valid}>{busy ? "Working..." : "Confirm"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
