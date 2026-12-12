"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarDays, Plus, Check, X } from "lucide-react";
import { api, post, patch } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, statusTone } from "@/components/ui";
import { fmtDate, todayISO } from "@/lib/utils";

interface LeaveType { id: string; name: string; code: string; annualQuota: string; isPaid: boolean; requiresDocument: boolean }
interface Balance { id: string; year: number; entitled: string; used: string; pending: string; carriedForward: string; leaveType: LeaveType }
interface Request {
  id: string;
  employeeId: string;
  startDate: string;
  endDate: string;
  days: string;
  isHalfDay: boolean;
  reason: string;
  status: string;
  reviewNote: string | null;
  employee?: { firstName: string; lastName: string; employeeCode: string };
  leaveType: LeaveType;
}

export default function LeavePage() {
  const [types, setTypes] = useState<LeaveType[]>([]);
  const [balances, setBalances] = useState<Balance[]>([]);
  const [requests, setRequests] = useState<Request[]>([]);
  const [pending, setPending] = useState<Request[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  const [canReverseApproved, setCanReverseApproved] = useState(false);
  const [viewerEmployeeId, setViewerEmployeeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ leaveTypeId: "", startDate: todayISO(), endDate: todayISO(), isHalfDay: false, reason: "" });
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ leaveTypes: LeaveType[]; balances: Balance[]; requests: Request[]; pending: Request[]; isApprover: boolean; canReverseApproved: boolean; viewerEmployeeId: string | null }>("/api/leave");
      setTypes(data.leaveTypes);
      setBalances(data.balances);
      setRequests(data.requests);
      setPending(data.pending);
      setIsApprover(data.isApprover);
      setCanReverseApproved(data.canReverseApproved);
      setViewerEmployeeId(data.viewerEmployeeId);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  async function apply() {
    setMsg(null);
    try {
      await post("/api/leave", form);
      setOpen(false);
      setForm({ leaveTypeId: "", startDate: todayISO(), endDate: todayISO(), isHalfDay: false, reason: "" });
      await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed");
    }
  }

  async function review(id: string, status: "APPROVED" | "REJECTED") {
    try {
      await patch(`/api/leave/requests/${id}`, { status });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    }
  }

  async function cancel(id: string) {
    if (!window.confirm("Cancel this leave request?")) return;
    setError(null);
    try {
      await patch(`/api/leave/requests/${id}`, { status: "CANCELLED" });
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
          <h1 className="text-xl font-bold text-slate-800">Leave</h1>
          <p className="text-sm text-slate-500">Balances, applications and approvals</p>
        </div>
        <button className="btn-primary" onClick={() => setOpen(true)}><Plus size={15} /> Apply leave</button>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      {/* Balances */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {balances.map((b) => {
          const entitled = Number(b.entitled) + Number(b.carriedForward);
          const available = entitled - Number(b.used) - Number(b.pending);
          return (
            <Card key={b.id}>
              <div className="flex items-center justify-between">
                <span className="rounded-lg bg-brand-50 p-2 text-brand-600"><CalendarDays size={18} /></span>
                <Badge tone="brand">{b.leaveType.code}</Badge>
              </div>
              <p className="mt-2 text-2xl font-bold">{available}<span className="text-sm font-normal text-slate-400"> / {entitled}</span></p>
              <p className="text-xs text-slate-500">{b.leaveType.name} · used {b.used} · pending {b.pending}</p>
            </Card>
          );
        })}
        {balances.length === 0 && <EmptyState title="No leave balances" hint="HR adds leave types in Settings → Leave types" />}
      </div>

      {/* Approvals */}
      {isApprover && pending.length > 0 && (
        <Card title={`Pending approvals (${pending.length})`}>
          <div className="divide-y divide-slate-100">
            {pending.map((p) => (
              <div key={p.id} className="flex flex-wrap items-center gap-3 py-2.5">
                <div className="flex-1">
                  <p className="text-sm font-medium">{p.employee?.firstName} {p.employee?.lastName} <span className="text-xs text-slate-400">{p.employee?.employeeCode}</span></p>
                  <p className="text-xs text-slate-500">
                    {p.leaveType.name} · {fmtDate(p.startDate)} → {fmtDate(p.endDate)} ({p.days}d) · {p.reason}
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
        </Card>
      )}

      {/* Requests */}
      <Card title="Leave requests">
        {requests.length === 0 ? (
          <EmptyState title="No leave requests yet" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px]">
              <thead className="border-b border-slate-100">
                <tr>
                  {isApprover && <th className="th">Employee</th>}
                  <th className="th">Type</th>
                  <th className="th">From</th>
                  <th className="th">To</th>
                  <th className="th">Days</th>
                  <th className="th">Status</th>
                  <th className="th">Reason</th>
                  <th className="th"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {requests.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50/60">
                    {isApprover && <td className="td font-medium">{r.employee?.firstName} {r.employee?.lastName}</td>}
                    <td className="td"><Badge tone="brand">{r.leaveType.code}</Badge></td>
                    <td className="td">{fmtDate(r.startDate)}</td>
                    <td className="td">{fmtDate(r.endDate)}</td>
                    <td className="td">{r.days}</td>
                    <td className="td"><Badge tone={statusTone(r.status)}>{r.status}</Badge></td>
                    <td className="td max-w-[180px] truncate text-xs text-slate-500">{r.reason}</td>
                    <td className="td">
                      {((r.status === "PENDING" && r.employeeId === viewerEmployeeId) || (r.status === "APPROVED" && canReverseApproved)) && (
                        <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => cancel(r.id)}>Cancel</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* Apply modal */}
      <Modal open={open} onClose={() => setOpen(false)} title="Apply for leave">
        <div className="space-y-3">
          <Field label="Leave type">
            <select className="input" value={form.leaveTypeId} onChange={(e) => setForm({ ...form, leaveTypeId: e.target.value })}>
              <option value="">Select leave type</option>
              {types.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.code})</option>)}
            </select>
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="From"><input type="date" className="input" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value, endDate: e.target.value > form.endDate ? e.target.value : form.endDate })} /></Field>
            <Field label="To"><input type="date" className="input" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} /></Field>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" checked={form.isHalfDay} onChange={(e) => setForm({ ...form, isHalfDay: e.target.checked })} /> Half day
          </label>
          <Field label="Reason"><textarea className="input" rows={3} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
          {msg && <p className="text-xs text-red-600">{msg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={apply} disabled={!form.leaveTypeId || form.reason.length < 3}>Submit</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
