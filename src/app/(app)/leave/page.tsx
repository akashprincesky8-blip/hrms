"use client";

import { useCallback, useEffect, useState } from "react";
import { CalendarDays, Plus, Check, X, ChevronLeft, ChevronRight } from "lucide-react";
import { api, patch } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, statusTone } from "@/components/ui";
import { fmtDate, todayISO } from "@/lib/utils";
import { submitOrQueue, saveDraft, loadDraft, clearDraft, QUEUE_EVENT } from "@/lib/offline";

const DRAFT = "leave-apply";
const blankForm = () => ({ leaveTypeId: "", startDate: todayISO(), endDate: todayISO(), isHalfDay: false, reason: "" });

interface LeaveType { id: string; name: string; code: string; annualQuota: string; accrualPerMonth?: string; isPaid: boolean; requiresDocument: boolean; sandwichRule?: boolean; accrualMode?: string }
interface CompOffExpiry { leaveTypeId: string; earnedOn: string; expiresOn: string; days: number }
const PAGE_SIZE = 50;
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
  const [pendingCount, setPendingCount] = useState(0);
  const [page, setPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [expiring, setExpiring] = useState<CompOffExpiry[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  const [canReverseApproved, setCanReverseApproved] = useState(false);
  const [viewerEmployeeId, setViewerEmployeeId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(blankForm);
  const [msg, setMsg] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await api<{ leaveTypes: LeaveType[]; balances: Balance[]; requests: Request[]; total: number; pending: Request[]; pendingCount: number; isApprover: boolean; canReverseApproved: boolean; viewerEmployeeId: string | null; compOffExpiring?: CompOffExpiry[] }>(`/api/leave?page=${page}&pageSize=${PAGE_SIZE}`);
      setTypes(data.leaveTypes);
      setBalances(data.balances);
      setRequests(data.requests);
      setTotal(data.total ?? data.requests.length);
      setPending(data.pending);
      setPendingCount(data.pendingCount ?? data.pending.length);
      setExpiring(data.compOffExpiring ?? []);
      setIsApprover(data.isApprover);
      setCanReverseApproved(data.canReverseApproved);
      setViewerEmployeeId(data.viewerEmployeeId);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [page]);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  useEffect(() => {
    load();
    // Offline applications that reach the server show up in the list.
    const onQueue = () => { if (navigator.onLine) void load(); };
    window.addEventListener(QUEUE_EVENT, onQueue);
    return () => window.removeEventListener(QUEUE_EVENT, onQueue);
  }, [load]);

  // Keep an unfinished application on this device (cleared on sign-out).
  useEffect(() => {
    if (!open) return;
    const t = setTimeout(() => void saveDraft(DRAFT, { ...form, isHalfDay: String(form.isHalfDay) }).catch(() => {}), 400);
    return () => clearTimeout(t);
  }, [form, open]);

  async function openApply() {
    setMsg(null);
    const d = await loadDraft(DRAFT).catch(() => null);
    if (d) setForm({ leaveTypeId: d.leaveTypeId ?? "", startDate: d.startDate || todayISO(), endDate: d.endDate || todayISO(), isHalfDay: d.isHalfDay === "true", reason: d.reason ?? "" });
    setOpen(true);
  }

  async function apply() {
    if (busy) return;
    setMsg(null);
    setBusy(true);
    try {
      const result = await submitOrQueue("/api/leave", form, "Leave application");
      setOpen(false);
      setForm(blankForm());
      await clearDraft(DRAFT).catch(() => {});
      setNotice(result.queued ? "You're offline: the leave application is saved on this device and will be sent when you reconnect. It is not submitted yet." : null);
      if (!result.queued) await load();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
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
        <button className="btn-primary" onClick={openApply}><Plus size={15} /> Apply leave</button>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{notice}</p>}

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
              {b.leaveType.accrualMode === "MONTHLY" && <p className="mt-1 text-[11px] text-slate-400">Accrues {b.leaveType.accrualPerMonth} a month (credited as each month completes)</p>}
              {expiring.filter((c) => c.leaveTypeId === b.leaveType.id).slice(0, 2).map((c) => (
                <p key={`${c.earnedOn}-${c.expiresOn}`} className="mt-1 text-[11px] text-amber-700">{c.days} day(s) expire after {fmtDate(c.expiresOn)}</p>
              ))}
            </Card>
          );
        })}
        {balances.length === 0 && <EmptyState title="No leave balances" hint="HR adds leave types in Settings → Leave types" />}
      </div>

      {/* Approvals */}
      {isApprover && pending.length > 0 && (
        <Card title={`Pending approvals (${pendingCount})`}>
          {pendingCount > pending.length && <p className="mb-2 text-xs text-slate-500">Showing the {pending.length} oldest; decide these to see the rest.</p>}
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
                  <button className="btn-primary !px-3 !py-1.5" aria-label={`Approve ${p.leaveType.name} for ${p.employee?.firstName ?? ""} ${p.employee?.lastName ?? ""}`} onClick={() => review(p.id, "APPROVED")}><Check size={14} /> Approve</button>
                  <button className="btn-secondary !px-3 !py-1.5" aria-label={`Reject ${p.leaveType.name} for ${p.employee?.firstName ?? ""} ${p.employee?.lastName ?? ""}`} onClick={() => review(p.id, "REJECTED")}><X size={14} /> Reject</button>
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
                    {isApprover && <td className="td font-medium">{r.employeeId === viewerEmployeeId ? "You" : <>{r.employee?.firstName} {r.employee?.lastName}</>}</td>}
                    <td className="td"><Badge tone="brand">{r.leaveType.code}</Badge></td>
                    <td className="td">{fmtDate(r.startDate)}</td>
                    <td className="td">{fmtDate(r.endDate)}</td>
                    <td className="td">{r.days}</td>
                    <td className="td">
                      <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                      {isApprover && r.status === "PENDING" && r.employeeId === viewerEmployeeId && <span className="ml-1 text-[11px] text-slate-500">waiting for review</span>}
                    </td>
                    <td className="td max-w-[180px] truncate text-xs text-slate-500">{r.reason}</td>
                    <td className="td">
                      {((r.status === "PENDING" && r.employeeId === viewerEmployeeId) || (r.status === "APPROVED" && canReverseApproved)) && (
                        <button className="btn-secondary !px-2.5 !py-1.5" aria-label={`Cancel ${r.leaveType.name} from ${fmtDate(r.startDate)}`} onClick={() => cancel(r.id)}>Cancel</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {pages > 1 && (
              <nav aria-label="Leave request pages" className="flex items-center justify-end gap-2 pt-3 text-xs text-slate-500">
                <span>Page {page} of {pages} · {total} requests</span>
                <button className="btn-secondary !px-2 !py-1" aria-label="Previous page" disabled={page <= 1} onClick={() => setPage((p) => Math.max(1, p - 1))}><ChevronLeft size={14} /></button>
                <button className="btn-secondary !px-2 !py-1" aria-label="Next page" disabled={page >= pages} onClick={() => setPage((p) => Math.min(pages, p + 1))}><ChevronRight size={14} /></button>
              </nav>
            )}
          </div>
        )}
      </Card>

      {/* Apply modal */}
      <Modal open={open} onClose={() => setOpen(false)} title="Apply for leave">
        <div className="space-y-3">
          <Field label="Leave type">
            <select className="input" aria-label="Leave type" value={form.leaveTypeId} onChange={(e) => setForm({ ...form, leaveTypeId: e.target.value })}>
              <option value="">Select leave type</option>
              {types.map((t) => <option key={t.id} value={t.id}>{t.name} ({t.code})</option>)}
            </select>
          </Field>
          {types.find((t) => t.id === form.leaveTypeId)?.sandwichRule && (
            <p className="rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
              Sandwich rule: week-offs and holidays that fall between two of your leave days in this request are counted as leave days too.
            </p>
          )}
          {types.find((t) => t.id === form.leaveTypeId)?.requiresDocument && (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
              This leave type needs a supporting document (e.g. a medical certificate). Submit the document to HR; it is verified before approval.
            </p>
          )}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <Field label="From"><input type="date" className="input" aria-label="Leave from" value={form.startDate} onChange={(e) => setForm({ ...form, startDate: e.target.value, endDate: e.target.value > form.endDate ? e.target.value : form.endDate })} /></Field>
            <Field label="To"><input type="date" className="input" aria-label="Leave to" value={form.endDate} onChange={(e) => setForm({ ...form, endDate: e.target.value })} /></Field>
          </div>
          <label className="flex items-center gap-2 text-sm text-slate-600">
            <input type="checkbox" aria-label="Half day" checked={form.isHalfDay} onChange={(e) => setForm({ ...form, isHalfDay: e.target.checked })} /> Half day
          </label>
          <Field label="Reason"><textarea className="input" rows={3} aria-label="Reason" value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
          {msg && <p className="text-xs text-red-600">{msg}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setOpen(false)}>Cancel</button>
            <button className="btn-primary" onClick={apply} disabled={busy || !form.leaveTypeId || form.reason.length < 3}>{busy ? "Sending…" : "Submit"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
