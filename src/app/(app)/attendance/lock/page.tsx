"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Check, ClipboardCheck, Lock, LockOpen, ShieldCheck } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { cn, fmtDate, fmtInstantDate } from "@/lib/utils";

type Status = "OPEN" | "HR_PREPARED" | "DEPT_VERIFIED" | "LOCK_REQUESTED" | "LOCKED";
type Capacity = "HEAD" | "MANAGER" | "ON_BEHALF" | null;

interface ExceptionItem { kind: string; id: string; employeeCode: string; employeeName: string; date: string; detail: string; href: string }
interface Department {
  id: string | null; name: string; code: string | null; employees: number; head: string | null;
  signOff: { by: string; at: string; note: string | null } | null; capacity: Capacity; canVerify: boolean;
}
interface LockView {
  month: string; locationId: string | null; scopeName: string;
  plants: { id: string; name: string; code: string | null; isActive: boolean }[];
  viewer: { role: string; canManage: boolean };
  attendanceLockRequired: boolean;
  status: Status; statusLabel: string;
  steps: { status: Status; label: string }[];
  period: null | {
    id: string; status: Status; unlockCount: number; approvalRequestId: string | null;
    preparedAt: string | null; preparedBy: string | null; requestedAt: string | null; requestedBy: string | null; lockedAt: string | null; lockedBy: string | null;
  };
  monthPeriods: { locationId: string | null; name: string; status: Status }[];
  conflict: string | null;
  exceptions: { items: ExceptionItem[]; counts: Record<string, number> | null; total: number; labels: Record<string, string> };
  departments: Department[];
  pendingDepartments: number;
  approval: null | { id: string; module: string; status: string; title: string; createdAt: string; decidedAt: string | null; link: string };
  pendingUnlock: boolean;
  payroll: null | { status: string; approved: boolean; paid: boolean };
  can: { prepare: boolean; requestLock: boolean; requestUnlock: boolean };
  unlockBlockedBy: string | null;
  events: { id: string; action: string; by: string; department: string | null; reason: string | null; createdAt: string }[];
}

type Pending =
  | { kind: "prepare" }
  | { kind: "request-lock" }
  | { kind: "request-unlock" }
  | { kind: "verify"; department: Department };

const EVENT_LABELS: Record<string, string> = {
  PREPARED: "Prepared by HR",
  VERIFIED: "Department signed off",
  LOCK_REQUESTED: "Lock requested",
  LOCKED: "Locked",
  LOCK_REJECTED: "Lock request rejected",
  LOCK_CANCELLED: "Lock request cancelled",
  UNLOCK_REQUESTED: "Unlock requested",
  UNLOCKED: "Unlocked",
  UNLOCK_REJECTED: "Unlock request rejected",
  UNLOCK_CANCELLED: "Unlock request cancelled",
};

const STATUS_TONE: Record<Status, "slate" | "blue" | "amber" | "green" | "brand"> = {
  OPEN: "slate", HR_PREPARED: "blue", DEPT_VERIFIED: "brand", LOCK_REQUESTED: "amber", LOCKED: "green",
};

function lastMonth(): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

export default function AttendanceLockPage() {
  const [month, setMonth] = useState(lastMonth);
  const [locationId, setLocationId] = useState("");
  const [view, setView] = useState<LockView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ month, ...(locationId ? { locationId } : {}) });
      setView(await api<LockView>(`/api/attendance/lock?${qs}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      setView(null);
    }
    setLoading(false);
  }, [month, locationId]);

  useEffect(() => { void load(); }, [load]);

  function open(next: Pending) {
    setPending(next);
    setText("");
    setActionError(null);
  }

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setActionError(null);
    const target = { month, locationId: locationId || null };
    try {
      if (pending.kind === "verify") await post("/api/attendance/lock", { action: "verify", ...target, departmentId: pending.department.id, note: text.trim() || null });
      else if (pending.kind === "request-unlock") await post("/api/attendance/lock", { action: "request-unlock", ...target, reason: text.trim() });
      else await post("/api/attendance/lock", { action: pending.kind, ...target });
      toast.success({
        prepare: "Month prepared; departments can now sign off",
        verify: "Department signed off",
        "request-lock": "Lock request sent for approval",
        "request-unlock": "Unlock request sent for approval",
      }[pending.kind]);
      setPending(null);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Action failed");
      // Refresh the exceptions list a refusal may refer to.
      void load();
    }
    setBusy(false);
  }

  const stepIndex = view ? view.steps.findIndex((s) => s.status === view.status) : 0;
  const needsText = pending?.kind === "request-unlock" || (pending?.kind === "verify" && pending.department.capacity === "ON_BEHALF");
  const minText = pending?.kind === "request-unlock" ? 10 : 5;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><Lock size={18} /> Attendance lock</h1>
          <p className="text-sm text-slate-500">Prepare, verify and lock a month&apos;s attendance before payroll</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Month">
            <input className="input" type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
          </Field>
          <Field label="Scope">
            <select className="input" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
              <option value="">Whole company</option>
              {view?.plants.map((p) => <option key={p.id} value={p.id}>{p.name}{p.isActive ? "" : " (inactive)"}</option>)}
            </select>
          </Field>
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {loading && !view && <Spinner />}

      {view && (
        <>
          {view.attendanceLockRequired && view.status !== "LOCKED" && (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">Payroll for {view.month} cannot run until this attendance is locked (company setting).</p>
          )}
          {view.conflict && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">{view.conflict}</p>}
          {view.monthPeriods.length > 0 && (
            <p className="text-xs text-slate-500">
              Periods for {view.month}: {view.monthPeriods.map((p) => `${p.name} – ${view.steps.find((s) => s.status === p.status)?.label ?? p.status}`).join(" · ")}
            </p>
          )}

          <Card title={`${view.scopeName} · ${view.month}`} action={<Badge tone={STATUS_TONE[view.status]}>{view.statusLabel}</Badge>}>
            <ol className="grid gap-2 sm:grid-cols-5" aria-label="Lock progress">
              {view.steps.map((step, i) => {
                const done = i < stepIndex || view.status === "LOCKED";
                const current = i === stepIndex && view.status !== "LOCKED";
                return (
                  <li key={step.status} aria-current={current ? "step" : undefined}
                    className={cn("flex items-center gap-2 rounded-lg border px-3 py-2 text-xs",
                      done && "border-emerald-200 bg-emerald-50 text-emerald-800",
                      current && "border-brand-300 bg-brand-50 font-semibold text-brand-800",
                      !done && !current && "border-slate-200 text-slate-500")}>
                    <span className={cn("flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[11px]", done ? "bg-emerald-600 text-white" : current ? "bg-brand-600 text-white" : "bg-slate-200 text-slate-600")}>
                      {done ? <Check size={12} /> : i + 1}
                    </span>
                    {step.label}
                  </li>
                );
              })}
            </ol>

            <dl className="mt-4 grid gap-2 text-xs text-slate-600 sm:grid-cols-3">
              <div><dt className="text-slate-400">Prepared</dt><dd>{view.period?.preparedAt ? `${fmtInstantDate(view.period.preparedAt)} by ${view.period.preparedBy ?? "—"}` : "—"}</dd></div>
              <div><dt className="text-slate-400">Lock requested</dt><dd>{view.period?.requestedAt ? `${fmtInstantDate(view.period.requestedAt)} by ${view.period.requestedBy ?? "—"}` : "—"}</dd></div>
              <div><dt className="text-slate-400">Locked</dt><dd>{view.period?.lockedAt ? `${fmtInstantDate(view.period.lockedAt)} by ${view.period.lockedBy ?? "—"}` : "—"}{view.period && view.period.unlockCount > 0 ? ` · unlocked ${view.period.unlockCount}×` : ""}</dd></div>
            </dl>

            {view.approval && (
              <p className="mt-3 text-sm text-slate-600">
                {view.approval.module === "ATTENDANCE_UNLOCK" ? "Unlock" : "Lock"} approval: <Badge tone={view.approval.status === "APPROVED" ? "green" : view.approval.status === "PENDING" ? "amber" : "red"}>{view.approval.status}</Badge>{" "}
                <Link href={view.approval.link} className="font-medium text-brand-700 hover:underline">Open approval</Link>
              </p>
            )}
            {view.payroll && <p className="mt-2 text-xs text-slate-500">Payroll for this month: {view.payroll.paid ? "paid" : view.payroll.approved ? "approved" : view.payroll.status.toLowerCase()}</p>}
            {view.unlockBlockedBy && <p className="mt-2 text-xs text-amber-700">{view.unlockBlockedBy}</p>}

            {view.viewer.canManage && (
              <div className="mt-4 flex flex-wrap gap-2">
                <button className="btn-primary" disabled={!view.can.prepare} onClick={() => open({ kind: "prepare" })}><ClipboardCheck size={15} /> Prepare month</button>
                <button className="btn-primary" disabled={!view.can.requestLock} onClick={() => open({ kind: "request-lock" })}><Lock size={15} /> Request lock</button>
                <button className="btn-secondary" disabled={!view.can.requestUnlock} onClick={() => open({ kind: "request-unlock" })}><LockOpen size={15} /> Request unlock</button>
              </div>
            )}
          </Card>

          <Card title="Exceptions" subtitle="Everything below must be resolved before the month can be prepared or locked">
            {view.exceptions.items.length === 0 ? (
              <EmptyState title="No open exceptions" hint="No pending regularizations, leave, overtime, open gate passes or incomplete punches in this scope" />
            ) : (
              <>
                {view.exceptions.counts && (
                  <div className="mb-3 flex flex-wrap gap-2">
                    {Object.entries(view.exceptions.counts).filter(([, n]) => n > 0).map(([kind, n]) => <Badge key={kind} tone="amber">{view.exceptions.labels[kind] ?? kind}: {n}</Badge>)}
                  </div>
                )}
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs text-slate-500">
                      <tr><th className="py-2 pr-3">Type</th><th className="py-2 pr-3">Employee</th><th className="py-2 pr-3">Date</th><th className="py-2 pr-3">Detail</th><th className="py-2" /></tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {view.exceptions.items.map((item) => (
                        <tr key={`${item.kind}-${item.id}`}>
                          <td className="py-2 pr-3"><Badge tone="amber">{view.exceptions.labels[item.kind] ?? item.kind}</Badge></td>
                          <td className="py-2 pr-3">{item.employeeName} <span className="text-xs text-slate-400">{item.employeeCode}</span></td>
                          <td className="py-2 pr-3">{fmtDate(item.date)}</td>
                          <td className="py-2 pr-3 text-slate-600">{item.detail}</td>
                          <td className="py-2 text-right"><Link href={item.href} className="text-xs font-medium text-brand-700 hover:underline">Resolve</Link></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {view.exceptions.total > view.exceptions.items.length && <p className="mt-2 text-xs text-slate-500">Showing {view.exceptions.items.length} of {view.exceptions.total}.</p>}
              </>
            )}
          </Card>

          <Card title="Department sign-off" subtitle={view.status === "OPEN" ? "Departments sign off after HR prepares the month" : `${view.pendingDepartments} department(s) still to sign off`}>
            {view.departments.length === 0 ? (
              <EmptyState title="No departments to show" hint="Nobody is on the rolls in this scope, or you sign off no department here" />
            ) : (
              <ul className="divide-y divide-slate-100">
                {view.departments.map((d) => (
                  <li key={d.id ?? "none"} className="flex flex-wrap items-center justify-between gap-3 py-2">
                    <div>
                      <p className="text-sm font-medium text-slate-800">{d.name} {d.code && <span className="text-xs text-slate-400">{d.code}</span>}</p>
                      <p className="text-xs text-slate-500">{d.employees} employee(s){d.head ? ` · Head: ${d.head}` : " · No head set"}</p>
                      {d.signOff && <p className="text-xs text-emerald-700">Signed off by {d.signOff.by} on {fmtInstantDate(d.signOff.at)}{d.signOff.note ? ` — ${d.signOff.note}` : ""}</p>}
                    </div>
                    {d.signOff ? <Badge tone="green"><ShieldCheck size={12} className="mr-1" /> Signed off</Badge>
                      : d.canVerify ? <button className="btn-secondary" onClick={() => open({ kind: "verify", department: d })}><Check size={15} /> {d.capacity === "ON_BEHALF" ? "Sign off on behalf" : "Sign off"}</button>
                      : <Badge>Waiting</Badge>}
                  </li>
                ))}
              </ul>
            )}
          </Card>

          <Card title="History">
            {view.events.length === 0 ? <EmptyState title="Nothing has happened for this period yet" /> : (
              <ul className="space-y-2 text-sm">
                {view.events.map((e) => (
                  <li key={e.id} className="flex flex-wrap gap-x-2 text-slate-600">
                    <span className="text-xs text-slate-400">{fmtInstantDate(e.createdAt)}</span>
                    <span className="font-medium text-slate-800">{EVENT_LABELS[e.action] ?? e.action}</span>
                    {e.department && <span>· {e.department}</span>}
                    <span>· {e.by}</span>
                    {e.reason && <span className="text-slate-500">— {e.reason}</span>}
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      <Modal open={!!pending} onClose={() => !busy && setPending(null)} title={
        pending?.kind === "prepare" ? "Prepare this month?" : pending?.kind === "request-lock" ? "Request the lock?" : pending?.kind === "request-unlock" ? "Request an unlock?" : `Sign off ${pending?.kind === "verify" ? pending.department.name : ""}?`
      }>
        <div className="space-y-3 text-sm text-slate-600">
          {pending?.kind === "prepare" && <p>HR confirms {view?.scopeName} attendance for {month} is complete. Departments are then asked to sign off. Preparing is refused while any exception remains.</p>}
          {pending?.kind === "request-lock" && <p>An approval request is sent. Once approved, attendance, regularizations, late adjustments and corrections for {month} become read-only.</p>}
          {pending?.kind === "request-unlock" && <p>Unlocking needs approval. When approved the month reopens for corrections and every department must sign off again. Approved or paid payroll can never be unlocked.</p>}
          {pending?.kind === "verify" && <p>You confirm the attendance of {pending.department.name} ({pending.department.employees} employee(s)) for {month} is correct.{pending.department.capacity === "ON_BEHALF" ? " You are signing on behalf of the department: add a note." : ""}</p>}
          {(pending?.kind === "verify" || pending?.kind === "request-unlock") && (
            <Field label={pending.kind === "request-unlock" ? "Reason (at least 10 characters)" : needsText ? "Note (required)" : "Note (optional)"}>
              <textarea className="input min-h-[80px]" value={text} maxLength={500} onChange={(e) => setText(e.target.value)} />
            </Field>
          )}
          {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setPending(null)} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={confirm} disabled={busy || (needsText && text.trim().length < minText)}>{busy ? "Working..." : "Confirm"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
