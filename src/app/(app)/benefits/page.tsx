"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { HeartPulse, Pencil, Plus, Trash2, UserPlus, X } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtDate, fmtMoney, todayISO } from "@/lib/utils";

interface Plan {
  id: string; name: string; kind: string; kindLabel: string; provider: string | null; policyNumber: string | null; sumInsured: number | null;
  employeeMonthly: number; employerMonthly: number; coverFrom: string; coverTo: string | null; deductViaPayroll: boolean; maxDependants: number;
  isActive: boolean; notes?: string | null; enrolments?: { total: number; active: number; pending: number };
}
interface PlansData { plans: Plan[]; kinds: { value: string; label: string }[]; viewer: { canManage: boolean } }
interface Dependant { name: string; relation: string; dateOfBirth?: string | null }
interface Enrolment {
  id: string; status: string; startsOn: string; endsOn: string | null; dependants: Dependant[]; employeeMonthly: number; employerMonthly: number;
  approvalRequestId: string | null; requestedById: string; decidedAt: string | null; createdAt: string;
  plan: { id: string; name: string; kindLabel: string; provider: string | null; deductViaPayroll: boolean };
  employee: { id: string; employeeCode: string; firstName: string; lastName: string; location: { name: string } | null };
}
interface EnrolmentsData { enrolments: Enrolment[]; viewer: { employeeId: string | null; canEnrolOthers: boolean; canManage: boolean; sub: string; admin: boolean } }

const RELATIONS = [["SPOUSE", "Spouse"], ["CHILD", "Child"], ["FATHER", "Father"], ["MOTHER", "Mother"], ["FATHER_IN_LAW", "Father-in-law"], ["MOTHER_IN_LAW", "Mother-in-law"], ["SIBLING", "Sibling"], ["OTHER", "Other"]] as const;
const STATUSES = ["PENDING", "ACTIVE", "ENDED", "REJECTED", "CANCELLED"] as const;
const statusTone = (status: string) => (status === "ACTIVE" ? "green" : status === "PENDING" ? "amber" : status === "REJECTED" ? "red" : "slate") as "green" | "amber" | "red" | "slate";
const person = (e: Enrolment["employee"]) => `${e.firstName} ${e.lastName}`;

type Tab = "plans" | "mine" | "all";
type Dialog =
  | { kind: "plan"; plan: Plan | null }
  | { kind: "enrol"; planId: string }
  | { kind: "end"; enrolment: Enrolment }
  | { kind: "cancel"; enrolment: Enrolment };

export default function BenefitsPage() {
  const [tab, setTab] = useState<Tab>("plans");
  const [plans, setPlans] = useState<PlansData | null>(null);
  const [mine, setMine] = useState<EnrolmentsData | null>(null);
  const [all, setAll] = useState<EnrolmentsData | null>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const load = useCallback(async () => {
    try {
      const [p, m] = await Promise.all([api<PlansData>("/api/benefits/plans"), api<EnrolmentsData>("/api/benefits/enrolments?mine=1")]);
      setPlans(p); setMine(m);
      if (m.viewer.canEnrolOthers) setAll(await api<EnrolmentsData>(`/api/benefits/enrolments${status ? `?status=${status}` : ""}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [status]);
  useEffect(() => { void load(); }, [load]);

  const viewer = mine?.viewer;
  const tabs: [Tab, string][] = [["plans", plans?.viewer.canManage ? "Plans" : "Available plans"], ["mine", "My enrolments"], ...(viewer?.canEnrolOthers ? [["all", "All enrolments"] as [Tab, string]] : [])];

  function onTabKey(e: KeyboardEvent, index: number) {
    const last = tabs.length - 1;
    const next = e.key === "ArrowRight" ? (index === last ? 0 : index + 1) : e.key === "ArrowLeft" ? (index === 0 ? last : index - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next === null) return;
    e.preventDefault();
    setTab(tabs[next][0]);
    tabRefs.current[next]?.focus();
  }

  const done = async (text: string) => { setDialog(null); setMessage(text); await load(); };
  const activePlans = plans?.plans.filter((p) => p.isActive) ?? [];

  async function removePlan(plan: Plan) {
    if (!window.confirm(plan.enrolments?.total ? `${plan.name} has enrolments, so it will be closed to new enrolments instead of deleted. Continue?` : `Delete ${plan.name}?`)) return;
    try {
      const result = await del<{ deleted: boolean }>(`/api/benefits/plans/${plan.id}`);
      await done(result.deleted ? "Plan deleted" : "Plan closed to new enrolments");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Benefits &amp; insurance</h1>
          <p className="text-sm text-slate-500">Group health, term and other plans; premiums are deducted through payroll</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {(viewer?.employeeId || viewer?.canEnrolOthers) && activePlans.length > 0 && (
            <button className="btn-secondary" onClick={() => setDialog({ kind: "enrol", planId: "" })}><UserPlus size={15} /> Enrol</button>
          )}
          {plans?.viewer.canManage && <button className="btn-primary" onClick={() => setDialog({ kind: "plan", plan: null })}><Plus size={15} /> New plan</button>}
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}

      <div role="tablist" aria-label="Benefits" className="flex flex-wrap gap-1 border-b border-slate-200">
        {tabs.map(([value, label], index) => (
          <button key={value} ref={(el) => { tabRefs.current[index] = el; }} role="tab" id={`tab-${value}`} aria-selected={tab === value} aria-controls="benefits-panel"
            tabIndex={tab === value ? 0 : -1} onKeyDown={(e) => onTabKey(e, index)} onClick={() => setTab(value)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === value ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {label}
          </button>
        ))}
      </div>

      <div id="benefits-panel" role="tabpanel" aria-labelledby={`tab-${tab}`}>
        {tab === "plans" && (
          <Card>
            {!plans ? <Spinner /> : plans.plans.length === 0 ? <EmptyState title="No benefit plans yet" hint={plans.viewer.canManage ? "Add the company's insurance and benefit plans" : undefined} /> : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px]">
                  <thead className="border-b border-slate-100">
                    <tr><th className="th">Plan</th><th className="th">Cover</th><th className="th">Monthly premium</th><th className="th">Dependants</th>{plans.viewer.canManage && <th className="th">Enrolled</th>}<th className="th"></th></tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                    {plans.plans.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/60">
                        <td className="td">
                          <p className="font-medium">{p.name} {!p.isActive && <Badge>Closed</Badge>}</p>
                          <p className="text-[11px] text-slate-500">{p.kindLabel}{p.provider ? ` · ${p.provider}` : ""}{p.policyNumber ? ` · Policy ${p.policyNumber}` : ""}</p>
                        </td>
                        <td className="td text-xs text-slate-600">
                          <p>{fmtDate(p.coverFrom)} – {p.coverTo ? fmtDate(p.coverTo) : "open"}</p>
                          {p.sumInsured != null && <p>Sum insured {fmtMoney(p.sumInsured)}</p>}
                        </td>
                        <td className="td text-xs text-slate-600">
                          <p>Employee {fmtMoney(p.employeeMonthly)}{p.deductViaPayroll ? " (payroll)" : " (not deducted)"}</p>
                          <p>Employer {fmtMoney(p.employerMonthly)}</p>
                        </td>
                        <td className="td text-xs text-slate-600">{p.maxDependants ? `Up to ${p.maxDependants}` : "None"}</td>
                        {plans.viewer.canManage && <td className="td text-xs text-slate-600">{p.enrolments?.active ?? 0} active{p.enrolments?.pending ? ` · ${p.enrolments.pending} pending` : ""}</td>}
                        <td className="td text-right">
                          <div className="flex justify-end gap-1">
                            {p.isActive && (viewer?.employeeId || viewer?.canEnrolOthers) && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setDialog({ kind: "enrol", planId: p.id })}>Enrol</button>}
                            {plans.viewer.canManage && <button className="btn-secondary !px-2 !py-1.5" aria-label={`Edit ${p.name}`} onClick={() => setDialog({ kind: "plan", plan: p })}><Pencil size={14} /></button>}
                            {plans.viewer.canManage && p.isActive && <button className="btn-secondary !px-2 !py-1.5" aria-label={`Delete or close ${p.name}`} onClick={() => void removePlan(p)}><Trash2 size={14} /></button>}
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
        {tab === "mine" && (
          <Card>
            {!mine ? <Spinner /> : !mine.viewer.employeeId ? <EmptyState title="Your login is not linked to an employee record" /> : (
              <EnrolmentTable rows={mine.enrolments} viewer={mine.viewer} showEmployee={false} onAction={setDialog} empty="You are not enrolled in any plan" />
            )}
          </Card>
        )}
        {tab === "all" && all && (
          <div className="space-y-3">
            <select aria-label="Status" className="input w-44" value={status} onChange={(e) => setStatus(e.target.value)}>
              <option value="">All statuses</option>
              {STATUSES.map((s) => <option key={s} value={s}>{s.charAt(0) + s.slice(1).toLowerCase()}</option>)}
            </select>
            <Card><EnrolmentTable rows={all.enrolments} viewer={all.viewer} showEmployee onAction={setDialog} empty="No enrolments" /></Card>
          </div>
        )}
      </div>

      {dialog?.kind === "plan" && plans && <PlanDialog plan={dialog.plan} kinds={plans.kinds} onClose={() => setDialog(null)} onDone={() => done(dialog.plan ? "Plan updated" : "Plan added")} />}
      {dialog?.kind === "enrol" && viewer && (
        <EnrolDialog plans={activePlans} planId={dialog.planId} canEnrolOthers={viewer.canEnrolOthers} selfId={viewer.employeeId}
          onClose={() => setDialog(null)} onDone={() => done("Enrolment sent for approval")} />
      )}
      {dialog?.kind === "end" && <EndDialog enrolment={dialog.enrolment} onClose={() => setDialog(null)} onDone={() => done("Enrolment ended")} />}
      {dialog?.kind === "cancel" && <CancelDialog enrolment={dialog.enrolment} onClose={() => setDialog(null)} onDone={() => done("Enrolment withdrawn")} />}
    </div>
  );
}

function EnrolmentTable({ rows, viewer, showEmployee, onAction, empty }: {
  rows: Enrolment[]; viewer: EnrolmentsData["viewer"]; showEmployee: boolean; onAction: (dialog: Dialog) => void; empty: string;
}) {
  if (!rows.length) return <EmptyState title={empty} />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[720px]">
        <thead className="border-b border-slate-100">
          <tr>{showEmployee && <th className="th">Employee</th>}<th className="th">Plan</th><th className="th">Status</th><th className="th">Cover</th><th className="th">Premium / month</th><th className="th">Dependants</th><th className="th"></th></tr>
        </thead>
        <tbody className="divide-y divide-slate-50">
          {rows.map((r) => (
            <tr key={r.id} className="hover:bg-slate-50/60">
              {showEmployee && (
                <td className="td"><p className="font-medium">{person(r.employee)}</p><p className="text-[11px] text-slate-500">{r.employee.employeeCode} · {r.employee.location?.name ?? "No plant"}</p></td>
              )}
              <td className="td"><p className="font-medium">{r.plan.name}</p><p className="text-[11px] text-slate-500">{r.plan.kindLabel}</p></td>
              <td className="td"><Badge tone={statusTone(r.status)}>{r.status}</Badge></td>
              <td className="td text-xs text-slate-600">From {fmtDate(r.startsOn)}{r.endsOn ? ` to ${fmtDate(r.endsOn)}` : ""}</td>
              <td className="td text-xs text-slate-600">{fmtMoney(r.employeeMonthly)}{r.plan.deductViaPayroll ? "" : " (not deducted)"}<p className="text-[11px] text-slate-400">Employer {fmtMoney(r.employerMonthly)}</p></td>
              <td className="td text-xs text-slate-600">{r.dependants.length ? r.dependants.map((x) => x.name).join(", ") : "—"}</td>
              <td className="td text-right">
                {r.status === "PENDING" && (r.requestedById === viewer.sub || viewer.admin) && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => onAction({ kind: "cancel", enrolment: r })}>Withdraw</button>}
                {r.status === "ACTIVE" && viewer.canManage && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => onAction({ kind: "end", enrolment: r })}>End</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function useSubmit(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await fn(); onDone(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }
  return { busy, run, errorView: error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null };
}

const num = (value: string) => (value.trim() === "" ? null : Number(value));

function PlanDialog({ plan, kinds, onClose, onDone }: { plan: Plan | null; kinds: PlansData["kinds"]; onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({
    name: plan?.name ?? "", kind: plan?.kind ?? kinds[0]?.value ?? "GROUP_HEALTH", provider: plan?.provider ?? "", policyNumber: plan?.policyNumber ?? "",
    sumInsured: plan?.sumInsured != null ? String(plan.sumInsured) : "", employeeMonthly: plan ? String(plan.employeeMonthly) : "", employerMonthly: plan ? String(plan.employerMonthly) : "0",
    coverFrom: plan?.coverFrom ?? "", coverTo: plan?.coverTo ?? "", deductViaPayroll: plan?.deductViaPayroll ?? true, maxDependants: plan ? String(plan.maxDependants) : "0",
    notes: plan?.notes ?? "", isActive: plan?.isActive ?? true,
  });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const { busy, run, errorView } = useSubmit(onDone);
  const body = {
    name: form.name, kind: form.kind, provider: form.provider || null, policyNumber: form.policyNumber || null, sumInsured: num(form.sumInsured),
    employeeMonthly: num(form.employeeMonthly) ?? 0, employerMonthly: num(form.employerMonthly) ?? 0, coverFrom: form.coverFrom, coverTo: form.coverTo || null,
    deductViaPayroll: form.deductViaPayroll, maxDependants: Number(form.maxDependants || 0), notes: form.notes || null, ...(plan ? { isActive: form.isActive } : {}),
  };
  return (
    <Modal open wide onClose={onClose} title={plan ? `Edit ${plan.name}` : "New benefit plan"}>
      <div className="space-y-3 text-sm">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Plan name"><input className="input" value={form.name} onChange={set("name")} maxLength={120} /></Field>
          <Field label="Type"><select className="input" value={form.kind} onChange={set("kind")}>{kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}</select></Field>
          <Field label="Insurer / provider"><input className="input" value={form.provider} onChange={set("provider")} maxLength={120} /></Field>
          <Field label="Policy number"><input className="input" value={form.policyNumber} onChange={set("policyNumber")} maxLength={80} /></Field>
          <Field label="Employee premium per month (₹)" hint={plan ? "Applies to new enrolments; existing ones keep their premium" : undefined}><input type="number" min={0} step="0.01" className="input" value={form.employeeMonthly} onChange={set("employeeMonthly")} /></Field>
          <Field label="Employer premium per month (₹)"><input type="number" min={0} step="0.01" className="input" value={form.employerMonthly} onChange={set("employerMonthly")} /></Field>
          <Field label="Sum insured (₹, optional)"><input type="number" min={0} className="input" value={form.sumInsured} onChange={set("sumInsured")} /></Field>
          <Field label="Dependants covered (max)"><input type="number" min={0} max={20} className="input" value={form.maxDependants} onChange={set("maxDependants")} /></Field>
          <Field label="Cover from"><input type="date" className="input" value={form.coverFrom} onChange={set("coverFrom")} /></Field>
          <Field label="Cover to (optional)"><input type="date" className="input" min={form.coverFrom || undefined} value={form.coverTo} onChange={set("coverTo")} /></Field>
        </div>
        <label className="flex items-center gap-2"><input type="checkbox" checked={form.deductViaPayroll} onChange={(e) => setForm({ ...form, deductViaPayroll: e.target.checked })} /> Deduct the employee premium through payroll</label>
        {plan && <label className="flex items-center gap-2"><input type="checkbox" checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.target.checked })} /> Open for new enrolments</label>}
        <Field label="Internal notes (HR only)"><textarea className="input min-h-[60px]" value={form.notes} onChange={set("notes")} maxLength={1000} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !form.name.trim() || !form.coverFrom || form.employeeMonthly === ""}
            onClick={() => run(() => (plan ? patch(`/api/benefits/plans/${plan.id}`, body) : post("/api/benefits/plans", body)))}>{plan ? "Save" : "Add plan"}</button>
        </div>
      </div>
    </Modal>
  );
}

function EnrolDialog({ plans, planId, canEnrolOthers, selfId, onClose, onDone }: {
  plans: Plan[]; planId: string; canEnrolOthers: boolean; selfId: string | null; onClose: () => void; onDone: () => void;
}) {
  const [form, setForm] = useState({ planId: planId || plans[0]?.id || "", employeeId: selfId ?? "", startsOn: todayISO() });
  const [dependants, setDependants] = useState<Dependant[]>([]);
  const [options, setOptions] = useState<{ id: string; employeeCode: string; firstName: string; lastName: string }[]>([]);
  useEffect(() => {
    if (canEnrolOthers) api<{ employees: typeof options }>("/api/employees?view=options&for=benefits.enrol").then((r) => setOptions(r.employees)).catch(() => setOptions([]));
  }, [canEnrolOthers]);
  const plan = plans.find((p) => p.id === form.planId);
  const max = plan?.maxDependants ?? 0;
  const { busy, run, errorView } = useSubmit(onDone);
  const setDependant = (index: number, patchValue: Partial<Dependant>) => setDependants(dependants.map((x, i) => (i === index ? { ...x, ...patchValue } : x)));
  return (
    <Modal open onClose={onClose} title="Enrol in a benefit plan">
      <div className="space-y-3 text-sm">
        <Field label="Plan">
          <select className="input" value={form.planId} onChange={(e) => { setForm({ ...form, planId: e.target.value }); setDependants([]); }}>
            {plans.map((p) => <option key={p.id} value={p.id}>{p.name} · {fmtMoney(p.employeeMonthly)}/month</option>)}
          </select>
        </Field>
        {canEnrolOthers && (
          <Field label="Employee">
            <select className="input" value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })}>
              <option value="">Select…</option>
              {options.map((o) => <option key={o.id} value={o.id}>{o.id === selfId ? "Myself" : `${o.firstName} ${o.lastName}`} · {o.employeeCode}</option>)}
            </select>
          </Field>
        )}
        <Field label="Cover starts" hint={plan ? `Plan cover ${fmtDate(plan.coverFrom)} – ${plan.coverTo ? fmtDate(plan.coverTo) : "open"}` : undefined}>
          <input type="date" className="input" min={plan?.coverFrom} max={plan?.coverTo ?? undefined} value={form.startsOn} onChange={(e) => setForm({ ...form, startsOn: e.target.value })} />
        </Field>
        <div className="space-y-2">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium text-slate-600">Dependants ({dependants.length}/{max})</span>
            <button type="button" className="btn-secondary !px-2.5 !py-1" disabled={dependants.length >= max} onClick={() => setDependants([...dependants, { name: "", relation: "SPOUSE", dateOfBirth: "" }])}><Plus size={13} /> Add</button>
          </div>
          {max === 0 && <p className="text-xs text-slate-500">This plan covers the employee only.</p>}
          {dependants.map((x, i) => (
            <div key={i} className="grid grid-cols-[1fr_8rem_9rem_auto] items-center gap-2">
              <input aria-label={`Dependant ${i + 1} name`} className="input" placeholder="Name" value={x.name} onChange={(e) => setDependant(i, { name: e.target.value })} maxLength={120} />
              <select aria-label={`Dependant ${i + 1} relation`} className="input" value={x.relation} onChange={(e) => setDependant(i, { relation: e.target.value })}>{RELATIONS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
              <input aria-label={`Dependant ${i + 1} date of birth`} type="date" className="input" max={todayISO()} value={x.dateOfBirth ?? ""} onChange={(e) => setDependant(i, { dateOfBirth: e.target.value })} />
              <button type="button" className="rounded p-1 text-slate-400 hover:bg-slate-100" aria-label={`Remove dependant ${i + 1}`} onClick={() => setDependants(dependants.filter((_, j) => j !== i))}><X size={14} /></button>
            </div>
          ))}
        </div>
        <p className="text-xs text-slate-500"><HeartPulse size={12} className="mr-1 inline" />The enrolment goes to approval; the premium is deducted from salary once it is active.</p>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !form.planId || !form.startsOn || (canEnrolOthers && !form.employeeId) || dependants.some((x) => !x.name.trim())}
            onClick={() => run(() => post("/api/benefits/enrolments", {
              planId: form.planId, startsOn: form.startsOn, ...(form.employeeId && form.employeeId !== selfId ? { employeeId: form.employeeId } : {}),
              dependants: dependants.map((x) => ({ name: x.name, relation: x.relation, dateOfBirth: x.dateOfBirth || null })),
            }))}>Send for approval</button>
        </div>
      </div>
    </Modal>
  );
}

function EndDialog({ enrolment, onClose, onDone }: { enrolment: Enrolment; onClose: () => void; onDone: () => void }) {
  const [endsOn, setEndsOn] = useState(todayISO());
  const [reason, setReason] = useState("");
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title={`End ${enrolment.plan.name} for ${person(enrolment.employee)}`}>
      <div className="space-y-3 text-sm">
        <Field label="Last covered day" hint="The premium is prorated up to this day; the month must not be processed in payroll yet">
          <input type="date" className="input" min={enrolment.startsOn} value={endsOn} onChange={(e) => setEndsOn(e.target.value)} />
        </Field>
        <Field label="Reason"><textarea className="input min-h-[70px]" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-danger" disabled={busy || !endsOn || !reason.trim()} onClick={() => run(() => patch(`/api/benefits/enrolments/${enrolment.id}`, { action: "end", endsOn, reason }))}>End enrolment</button>
        </div>
      </div>
    </Modal>
  );
}

function CancelDialog({ enrolment, onClose, onDone }: { enrolment: Enrolment; onClose: () => void; onDone: () => void }) {
  const [reason, setReason] = useState("");
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title={`Withdraw enrolment in ${enrolment.plan.name}`}>
      <div className="space-y-3 text-sm">
        <Field label="Reason"><textarea className="input min-h-[70px]" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={1000} /></Field>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Keep it</button>
          <button className="btn-danger" disabled={busy || !reason.trim()} onClick={() => run(() => patch(`/api/benefits/enrolments/${enrolment.id}`, { action: "cancel", reason }))}>Withdraw</button>
        </div>
      </div>
    </Modal>
  );
}
