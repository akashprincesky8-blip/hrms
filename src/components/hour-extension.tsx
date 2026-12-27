"use client";

/**
 * Late-arrival extra-time flow.
 *
 * When the shift has closed and an employee is still working — the classic
 * "let" case in a factory — the employee asks HR for the extra minutes. The
 * request shows the exact extra time detected from the punch pair, and HR
 * decides how much to approve and how much becomes compensatory off instead of
 * pay. Approved payable minutes land in the normal overtime ledger, so payroll,
 * statutory caps and Tally all keep one source of truth.
 */
import { useCallback, useEffect, useState } from "react";
import { AlarmClock, Check, Clock, Hourglass, X } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, statusTone } from "@/components/ui";
import { currentMonth, fmtDate, fmtMinutes } from "@/lib/utils";

interface Eligibility {
  eligible: boolean;
  date: string;
  extraMinutes: number;
  requestableMinutes: number;
  minimumMinutes: number;
  dailyCapMinutes: number;
  reason: string | null;
  existing: { id: string; status: string; requestedMinutes: number; approvedMinutes: number } | null;
}

interface Row {
  id: string;
  date: string;
  status: string;
  requestedMinutes: number;
  approvedMinutes: number;
  compOffMinutes: number;
  category: string;
  reason: string;
  reviewNote: string | null;
  sessionEnd: string;
  own: boolean;
  canReview: boolean;
  employee: { employeeCode: string; firstName: string; lastName: string; id: string };
  attendance: { checkInAt: string | null; checkOutAt: string | null; workedMinutes: number; status: string };
}

interface Policy {
  compOffEnabled: boolean;
  compOffRate: number;
  compOffExpiryDays: number;
  /** A "CO" leave type exists to receive the credit. */
  compOffLeaveType?: boolean;
  dayMinutes?: number;
}

export default function HourExtensionPanel({ self = false }: { self?: boolean }) {
  const [month, setMonth] = useState(() => currentMonth());
  const [rows, setRows] = useState<Row[]>([]);
  const [isApprover, setIsApprover] = useState(false);
  const [policy, setPolicy] = useState<Policy | null>(null);
  const [eligible, setEligible] = useState<Eligibility | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [requestOpen, setRequestOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [review, setReview] = useState<Row | null>(null);
  const [reviewForm, setReviewForm] = useState({ approve: true, approvedMinutes: 0, compOffMinutes: 0, note: "" });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [data, today] = await Promise.all([
        api<{ rows: Row[]; isApprover: boolean; policy: Policy }>(`/api/attendance/hour-extension?month=${month}`),
        // Everyone with an employee profile can ask for their own extra time,
        // also from the main Attendance page (not only the punch app).
        api<Eligibility>("/api/attendance/hour-extension", { method: "PATCH" }).catch(() => null),
      ]);
      setRows(data.rows);
      setIsApprover(data.isApprover);
      setPolicy(data.policy);
      setEligible(today);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load extra-time requests");
    }
    setLoading(false);
  }, [month]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submitRequest() {
    if (!eligible) return;
    setBusy(true);
    setError(null);
    try {
      await post("/api/attendance/hour-extension", { action: "request", date: eligible.date, reason });
      setRequestOpen(false);
      setReason("");
      setMsg("Request sent to HR. You will see the decision here.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not send the request");
    }
    setBusy(false);
  }

  async function submitReview() {
    if (!review) return;
    setBusy(true);
    setError(null);
    try {
      await post("/api/attendance/hour-extension", { action: "review", id: review.id, ...reviewForm });
      setReview(null);
      setMsg(reviewForm.approve ? "Extra time approved." : "Request rejected.");
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not record the decision");
    }
    setBusy(false);
  }

  if (loading) return <Spinner label="Loading extra-time requests…" />;

  const pending = rows.filter((r) => r.canReview);

  return (
    <Card
      title="Extra time after shift"
      subtitle={
        isApprover
          ? "Employees who stayed past closing time ask here. Approved minutes flow into overtime; the rest can be given as compensatory off."
          : "Stayed back after your shift closed? Ask HR for that time — it is paid or given as compensatory off once approved."
      }
      action={
        <input type="month" value={month} onChange={(e) => setMonth(e.target.value)} className="input w-40" aria-label="Month" />
      }
    >
      <div className="space-y-3">
        {msg && <p className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{msg}</p>}
        {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

        {eligible && (self || eligible.eligible || eligible.existing) && (
          <div className={`rounded-lg p-3 text-sm ${eligible.eligible ? "bg-amber-50 text-amber-900" : "bg-slate-50 text-slate-600"}`}>
            <div className="flex flex-wrap items-center gap-2">
              <AlarmClock size={16} />
              {eligible.eligible ? (
                <>
                  <span>
                    You worked <b>{fmtMinutes(eligible.extraMinutes)}</b> beyond your shift closing on {fmtDate(eligible.date)}.
                  </span>
                  <button className="btn-primary ml-auto" onClick={() => { setRequestOpen(true); setReason(""); }}>
                    Request this extra time
                  </button>
                </>
              ) : eligible.existing ? (
                <span>
                  Your extra-time request for {fmtDate(eligible.date)} is <Badge tone={statusTone(eligible.existing.status)}>{eligible.existing.status}</Badge>{" "}
                  {eligible.existing.status === "APPROVED" && <>· {fmtMinutes(eligible.existing.approvedMinutes)} approved</>}
                </span>
              ) : (
                <span>{eligible.reason ?? "No extra time to request today."}</span>
              )}
            </div>
            {eligible.eligible && (
              <p className="mt-1 text-xs opacity-80">
                Minimum {eligible.minimumMinutes} min · daily cap {fmtMinutes(eligible.dailyCapMinutes)} · approval is by HR, not automatic.
              </p>
            )}
          </div>
        )}

        {isApprover && pending.length > 0 && (
          <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
            <p className="flex items-center gap-1 text-sm font-medium text-amber-900">
              <Hourglass size={15} /> {pending.length} request{pending.length > 1 ? "s" : ""} waiting for you
            </p>
          </div>
        )}

        {rows.length === 0 ? (
          <EmptyState title="No extra-time requests this month" hint={self ? "Staying past closing time will let you request it here." : undefined} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="text-left text-xs uppercase text-slate-400">
                <tr>
                  <th className="py-2">Date</th>
                  {isApprover && <th className="py-2">Employee</th>}
                  <th className="py-2">Extra time</th>
                  <th className="py-2">Category</th>
                  <th className="py-2">Approved</th>
                  <th className="py-2">Status</th>
                  <th className="py-2" />
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.id} className="border-t border-slate-100 align-top">
                    <td className="py-2">
                      <p className="font-medium text-slate-700">{fmtDate(r.date)}</p>
                      <p className="text-[11px] text-slate-400">
                        <Clock size={10} className="mr-1 inline" />
                        out {r.attendance.checkOutAt ? new Date(r.attendance.checkOutAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—"}
                      </p>
                    </td>
                    {isApprover && (
                      <td className="py-2">
                        <p className="text-slate-700">{r.employee.firstName} {r.employee.lastName}</p>
                        <p className="text-[11px] text-slate-400">{r.employee.employeeCode}</p>
                      </td>
                    )}
                    <td className="py-2 text-slate-600">{fmtMinutes(r.requestedMinutes)}</td>
                    <td className="py-2"><Badge tone={r.category === "WEEKDAY" ? "slate" : "blue"}>{r.category.replace("_", " ")}</Badge></td>
                    <td className="py-2 text-slate-600">
                      {r.status === "APPROVED" ? (
                        <>
                          {fmtMinutes(r.approvedMinutes)}
                          {r.compOffMinutes > 0 && <span className="block text-[11px] text-slate-400">{fmtMinutes(r.compOffMinutes)} as comp-off</span>}
                        </>
                      ) : (
                        "—"
                      )}
                    </td>
                    <td className="py-2">
                      <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                      <p className="mt-1 max-w-[200px] truncate text-[11px] text-slate-400" title={r.reviewNote ?? r.reason}>{r.reviewNote ?? r.reason}</p>
                    </td>
                    <td className="py-2 text-right">
                      {r.canReview && (
                        <button
                          className="btn-secondary"
                          onClick={() => {
                            setReview(r);
                            setReviewForm({ approve: true, approvedMinutes: r.requestedMinutes, compOffMinutes: 0, note: "" });
                          }}
                        >
                          Review
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {policy && (
          <p className="text-[11px] text-slate-400">
            Compensatory off is {policy.compOffEnabled ? `available (rate ${policy.compOffRate}×, expires in ${policy.compOffExpiryDays} days)` : "disabled for this company"}.
            Approved extra time is always checked against the daily overtime cap, payroll lock and working-day category.
          </p>
        )}
      </div>

      <Modal open={requestOpen} onClose={() => setRequestOpen(false)} title="Request extra time">
        <div className="space-y-3">
          {eligible && (
            <p className="rounded bg-slate-50 px-3 py-2 text-sm text-slate-600">
              {fmtDate(eligible.date)} · {fmtMinutes(eligible.extraMinutes)} beyond shift closing · up to {fmtMinutes(eligible.requestableMinutes)} can be requested after the daily cap.
            </p>
          )}
          <Field label="What did you work on?" hint="At least 5 characters — HR uses this for the decision">
            <textarea className="input" rows={3} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setRequestOpen(false)}>Cancel</button>
            <button className="btn-primary" disabled={busy || reason.trim().length < 5} onClick={() => void submitRequest()}>
              Send to HR
            </button>
          </div>
        </div>
      </Modal>

      <Modal open={!!review} onClose={() => setReview(null)} title="Review extra time">
        {review && (
          <div className="space-y-3">
            <p className="rounded bg-slate-50 px-3 py-2 text-sm text-slate-600">
              {review.employee.firstName} {review.employee.lastName} · {fmtDate(review.date)} · requested {fmtMinutes(review.requestedMinutes)}
              <span className="mt-1 block text-xs">{review.reason}</span>
            </p>
            <Field label="Decision">
              <select className="input" value={reviewForm.approve ? "1" : "0"} onChange={(e) => setReviewForm({ ...reviewForm, approve: e.target.value === "1" })}>
                <option value="1">Approve extra time</option>
                <option value="0">Reject</option>
              </select>
            </Field>
            {reviewForm.approve && (
              <>
                <Field label="Approved minutes" hint={`Cannot exceed the requested ${review.requestedMinutes} minutes`}>
                  <input
                    type="number"
                    className="input"
                    min={0}
                    max={review.requestedMinutes}
                    value={reviewForm.approvedMinutes}
                    onChange={(e) => setReviewForm({ ...reviewForm, approvedMinutes: Math.min(Number(e.target.value), review.requestedMinutes) })}
                  />
                </Field>
                {policy?.compOffEnabled && (
                  <Field
                    label="Of which compensatory off (minutes)"
                    hint={policy.compOffLeaveType === false
                      ? "No Comp Off leave type (code CO) is set up in Settings → Leave types, so comp-off cannot be credited — approve the time as paid overtime."
                      : `Credited to the employee's Comp Off (CO) leave balance to the nearest hundredth of a day${policy.dayMinutes ? ` (1 day = ${policy.dayMinutes} min × rate ${policy.compOffRate}; ${reviewForm.compOffMinutes || 60} min = ${(Math.round(((reviewForm.compOffMinutes || 60) * policy.compOffRate / policy.dayMinutes) * 100) / 100).toFixed(2)} day)` : ""}; the rest is paid at the applicable overtime rate.`}
                  >
                    <input
                      type="number"
                      className="input"
                      min={0}
                      max={reviewForm.approvedMinutes}
                      value={reviewForm.compOffMinutes}
                      onChange={(e) => setReviewForm({ ...reviewForm, compOffMinutes: Math.min(Number(e.target.value), reviewForm.approvedMinutes) })}
                    />
                  </Field>
                )}
              </>
            )}
            <Field label="Note for the employee">
              <input className="input" value={reviewForm.note} onChange={(e) => setReviewForm({ ...reviewForm, note: e.target.value })} />
            </Field>
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setReview(null)}><X size={15} /> Cancel</button>
              <button className="btn-primary" disabled={busy} onClick={() => void submitReview()}>
                <Check size={15} /> {reviewForm.approve ? "Approve" : "Reject"}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </Card>
  );
}
