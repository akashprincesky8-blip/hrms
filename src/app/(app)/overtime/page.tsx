"use client";

import { useCallback, useEffect, useState } from "react";
import { Timer, Plus, Check, X } from "lucide-react";
import { api, post, patch } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, statusTone } from "@/components/ui";
import { fmtDate, fmtMinutes, currentMonth, todayISO } from "@/lib/utils";

interface OtLog {
  id: string;
  date: string;
  otType: string;
  plannedMinutes: number | null;
  actualMinutes: number;
  multiplier: string | number;
  status: string;
  reason: string | null;
  own?: boolean;
  employee?: { firstName: string; lastName: string; employeeCode: string };
  shiftType?: { name: string } | null;
}

interface Policy {
  enabled: boolean;
  weekdayMultiplier: number;
  weekOffMultiplier: number;
  holidayMultiplier: number;
  nightShiftExtra: number;
  dailyCapHours: number;
  weeklyCapHours: number;
  monthlyCapHours: number;
  minMinutesPerBlock: number;
  requirePreApproval: boolean;
}

export default function OvertimePage() {
  const [logs, setLogs] = useState<OtLog[]>([]);
  const [pending, setPending] = useState<OtLog[]>([]);
  const [pendingPage, setPendingPage] = useState(1);
  const [pendingMeta, setPendingMeta] = useState({ total: 0, totalPages: 1 });
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [monthApprovedMinutes, setMonthApprovedMinutes] = useState(0);
  const [isApprover, setIsApprover] = useState(false);
  const [month, setMonth] = useState(currentMonth());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reqOpen, setReqOpen] = useState(false);
  const [form, setForm] = useState({ date: todayISO(), plannedMinutes: 60, reason: "" });
  const [formMsg, setFormMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ logs: OtLog[]; pending: OtLog[]; pendingMeta: { total: number; totalPages: number }; policy: Policy; monthApprovedMinutes: number; isApprover: boolean }>(
        `/api/overtime?month=${month}&page=${pendingPage}`
      );
      setLogs(data.logs);
      setPending(data.pending);
      setPendingMeta(data.pendingMeta);
      // The last item of the last page was reviewed: step back a page.
      if (pendingPage > data.pendingMeta.totalPages) setPendingPage(data.pendingMeta.totalPages);
      setPolicy(data.policy);
      setMonthApprovedMinutes(data.monthApprovedMinutes);
      setIsApprover(data.isApprover);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [month, pendingPage]);

  useEffect(() => {
    load();
  }, [load]);

  async function submitRequest() {
    setFormMsg(null);
    try {
      await post("/api/overtime", form);
      setReqOpen(false);
      setForm({ date: todayISO(), plannedMinutes: 60, reason: "" });
      await load();
    } catch (e) {
      setFormMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function review(id: string, status: "APPROVED" | "REJECTED") {
    try {
      await patch(`/api/overtime/${id}`, { status });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    }
  }

  if (loading && !policy) return <Spinner />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Overtime</h1>
          <p className="text-sm text-slate-500">Auto-detected from punches, capped and approval-controlled</p>
        </div>
        <div className="flex gap-2">
          <input type="month" aria-label="Month" value={month} onChange={(e) => { setMonth(e.target.value); setPendingPage(1); }} className="input w-44" />
          <button className="btn-primary" onClick={() => setReqOpen(true)}>
            <Plus size={15} /> Request OT
          </button>
        </div>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      {/* Policy + usage */}
      {policy && (
        <div className="grid gap-4 md:grid-cols-2">
          <Card title="OT policy" subtitle="Configurable per company in Settings">
            <div className="grid grid-cols-2 gap-x-6 gap-y-2 text-sm text-slate-600">
              <span>Weekday: <b>{policy.weekdayMultiplier}x</b></span>
              <span>Week-off: <b>{policy.weekOffMultiplier}x</b></span>
              <span>Holiday: <b>{policy.holidayMultiplier}x</b></span>
              <span>Night shift: <b>+{policy.nightShiftExtra}</b></span>
              <span>Daily cap: <b>{policy.dailyCapHours}h</b></span>
              <span>Weekly cap: <b>{policy.weeklyCapHours}h</b></span>
              <span>Monthly cap: <b>{policy.monthlyCapHours}h</b></span>
              <span>Min block: <b>{policy.minMinutesPerBlock}m</b></span>
              <span>Pre-approval: <b>{policy.requirePreApproval ? "Required" : "Not required"}</b></span>
            </div>
          </Card>
          <Card title="Your OT usage this month" subtitle={month}>
            <div className="flex items-center gap-4">
              <span className="rounded-xl bg-emerald-50 p-3 text-emerald-600"><Timer size={24} /></span>
              <div className="flex-1">
                <div className="flex items-end justify-between">
                  <p className="text-2xl font-bold">{fmtMinutes(monthApprovedMinutes)}</p>
                  <p className="text-xs text-slate-400">cap {policy.monthlyCapHours}h</p>
                </div>
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-slate-100">
                  <div
                    className="h-full rounded-full bg-emerald-500"
                    style={{ width: `${Math.min(100, (monthApprovedMinutes / (policy.monthlyCapHours * 60)) * 100)}%` }}
                  />
                </div>
              </div>
            </div>
          </Card>
        </div>
      )}

      {/* Approvals */}
      {isApprover && pendingMeta.total > 0 && (
        <Card title={`Pending approvals (${pendingMeta.total})`}>
          <div className="divide-y divide-slate-100">
            {pending.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center gap-3 py-2.5">
                <div className="flex-1">
                  <p className="text-sm font-medium">
                    {p.employee?.firstName} {p.employee?.lastName} <span className="text-xs text-slate-400">{p.employee?.employeeCode}</span>
                  </p>
                  <p className="text-xs text-slate-500">
                    {fmtDate(p.date)} · {p.actualMinutes ? fmtMinutes(p.actualMinutes) : `${p.plannedMinutes ?? 0}m planned`}
                    {p.reason ? ` · ${p.reason}` : ""}
                  </p>
                </div>
                <Badge tone={statusTone(p.status)}>{p.status}</Badge>
                <div className="flex gap-2">
                  <button className="btn-primary !px-3 !py-1.5" onClick={() => review(p.id, "APPROVED")}><Check size={14} /> Approve</button>
                  <button className="btn-secondary !px-3 !py-1.5" onClick={() => review(p.id, "REJECTED")}><X size={14} /> Reject</button>
                </div>
              </div>
            ))}
          </div>
          {pendingMeta.totalPages > 1 && (
            <div className="mt-3 flex items-center justify-end gap-2 text-xs text-slate-500">
              <span>Page {pendingPage} of {pendingMeta.totalPages}</span>
              <button className="btn-secondary !py-1" disabled={pendingPage <= 1} onClick={() => setPendingPage((p) => p - 1)}>Previous</button>
              <button className="btn-secondary !py-1" disabled={pendingPage >= pendingMeta.totalPages} onClick={() => setPendingPage((p) => p + 1)}>Next</button>
            </div>
          )}
        </Card>
      )}

      {/* Log table */}
      <Card title={`Overtime log — ${month}`}>
        {loading ? (
          <Spinner />
        ) : logs.length === 0 ? (
          <EmptyState title="No overtime recorded this month" hint="OT is auto-detected when you work beyond your shift" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px]">
              <thead className="border-b border-slate-100">
                <tr>
                  {isApprover && <th className="th">Employee</th>}
                  <th className="th">Date</th>
                  <th className="th">Type</th>
                  <th className="th">Minutes</th>
                  <th className="th">Multiplier</th>
                  <th className="th">Status</th>
                  <th className="th">Reason</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {logs.map((l) => (
                  <tr key={l.id} className="hover:bg-slate-50/60">
                    {isApprover && <td className="td font-medium">{l.own ? "You" : <>{l.employee?.firstName} {l.employee?.lastName}</>}</td>}
                    <td className="td">{fmtDate(l.date)}</td>
                    <td className="td"><Badge tone={l.otType === "HOLIDAY" || l.otType === "WEEK_OFF" ? "brand" : "slate"}>{l.otType}</Badge></td>
                    <td className="td font-medium">{l.actualMinutes ? `${l.actualMinutes}m` : l.plannedMinutes ? <span title="Requested in advance; filled in from your punches at checkout">{l.plannedMinutes}m planned</span> : "0m"}</td>
                    <td className="td">{Number(l.multiplier)}x</td>
                    <td className="td">
                      <Badge tone={statusTone(l.status)}>{l.status}</Badge>
                      {l.own && isApprover && (l.status === "PENDING" || l.status === "AUTO_DRAFT") && <span className="ml-1 text-[11px] text-slate-500">waiting for review</span>}
                    </td>
                    <td className="td max-w-[180px] truncate text-xs text-slate-500">{l.reason ?? "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Request modal */}
      <Modal open={reqOpen} onClose={() => setReqOpen(false)} title="Request overtime">
        <div className="space-y-3">
          <Field label="Date">
            <input type="date" className="input" value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} />
          </Field>
          <Field label="Planned overtime (minutes)" hint="Minimum 15 minutes">
            <input
              type="number"
              className="input"
              min={15}
              max={720}
              step={15}
              value={form.plannedMinutes}
              onChange={(e) => setForm({ ...form, plannedMinutes: Number(e.target.value) })}
            />
          </Field>
          <Field label="Reason" hint="e.g. rush order on Line 2, machine breakdown recovery">
            <textarea className="input" rows={3} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} />
          </Field>
          {formMsg && <p className="text-xs text-red-600">{formMsg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setReqOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={submitRequest} disabled={form.reason.length < 3}>Submit</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
