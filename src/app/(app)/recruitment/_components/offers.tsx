"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { FileText, Plus, UserCheck } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate, fmtMoney, todayISO } from "@/lib/utils";
import { SKILL_CATEGORIES, SKILL_LABELS } from "@/lib/statutory-rules";
import { ErrorNote, OFFER_TONE, Pills, useLoad, type Option } from "./shared";

interface Offer {
  id: string; status: string; statusLabel: string;
  candidate: { applicationId: string; name: string; email: string; phone: string | null; stage: string };
  opening: { id: string; title: string };
  designation: string | null; department: string | null; location: string | null; structure: string | null;
  basicMonthly: number | null; ctcAnnual: number | null; joiningDate: string; expiresOn: string; decidedAt: string | null; declineReason: string | null;
  createdAt: string; createdBy: string | null; employeeId: string | null;
  approval: { id: string; status: string } | null; letter: { id: string; refNo: string; issuedOn: string } | null; actions: string[];
}
interface OffersView {
  offers: Offer[];
  options: {
    candidates: { id: string; candidateName: string; opening: string; designationId: string | null; departmentId: string | null; locationId: string | null }[];
    structures: { id: string; name: string; isDefault: boolean }[]; templates: Option[];
    departments: { id: string; name: string; locationId: string | null }[]; designations: { id: string; title: string }[]; plants: Option[];
  } | null;
  viewer: { canManage: boolean };
}
interface Letter { id: string; refNo: string; subject: string; body: string; issuedOn: string; recipient: string | null }

const FILTERS = [["", "All"], ["PENDING", "Pending approval"], ["APPROVED", "Approved"], ["SENT", "Sent"], ["ACCEPTED", "Accepted"], ["CONVERTED", "Joined"], ["DECLINED", "Declined"], ["EXPIRED", "Expired"], ["WITHDRAWN", "Withdrawn"], ["REJECTED", "Rejected"]] as const;
type Filter = (typeof FILTERS)[number][0];
const ACTION_LABEL: Record<string, string> = { submit: "Send for approval", send: "Mark sent", accept: "Accepted", decline: "Declined", withdraw: "Withdraw", convert: "Convert to employee" };
const fetcher = (url: string) => api<OffersView>(url);

const emptyOffer = (applicationId = "") => ({ applicationId, designationId: "", departmentId: "", locationId: "", structureId: "", basicMonthly: "", ctcAnnual: "", joiningDate: "", expiresOn: "", submit: true });

export function OffersTab({ createFor, onDone }: { createFor: string | null; onDone: () => void }) {
  const [filter, setFilter] = useState<Filter>("");
  const { data, error, loading, reload } = useLoad(`/api/recruitment/offers${filter ? `?status=${filter}` : ""}`, fetcher);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState(emptyOffer);
  const [acting, setActing] = useState<{ row: Offer; action: string } | null>(null);
  const [reason, setReason] = useState("");
  const [templateId, setTemplateId] = useState("");
  const [converting, setConverting] = useState<Offer | null>(null);
  const [letters, setLetters] = useState<Letter[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const options = data?.options;

  const pickCandidate = useCallback((applicationId: string) => {
    const c = options?.candidates.find((x) => x.id === applicationId);
    setForm((f) => ({ ...f, applicationId, designationId: c?.designationId ?? "", departmentId: c?.departmentId ?? "", locationId: c?.locationId ?? "" }));
  }, [options]);

  useEffect(() => {
    if (!createFor || !options) return;
    setForm(emptyOffer());
    pickCandidate(createFor);
    setFormError(null);
    setCreating(true);
    onDone();
  }, [createFor, options, pickCandidate, onDone]);

  async function create() {
    setBusy(true);
    setFormError(null);
    try {
      await post("/api/recruitment/offers", {
        applicationId: form.applicationId, designationId: form.designationId || null, departmentId: form.departmentId || null, locationId: form.locationId || null,
        structureId: form.structureId || null, basicMonthly: Number(form.basicMonthly), ctcAnnual: Number(form.ctcAnnual),
        joiningDate: form.joiningDate, expiresOn: form.expiresOn, submit: form.submit,
      });
      toast.success(form.submit ? "Offer sent for approval" : "Offer saved as draft");
      setCreating(false);
      await reload();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Could not create the offer");
    }
    setBusy(false);
  }

  async function act() {
    if (!acting) return;
    setBusy(true);
    setFormError(null);
    try {
      const body: Record<string, unknown> = { action: acting.action };
      if (acting.action === "decline" || acting.action === "withdraw") body.reason = reason.trim();
      if (acting.action === "send" && templateId) body.templateId = templateId;
      await post(`/api/recruitment/offers/${encodeURIComponent(acting.row.id)}`, body);
      toast.success("Offer updated");
      setActing(null);
      await reload();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Action failed");
    }
    setBusy(false);
  }

  async function showLetters(row: Offer) {
    try {
      setLetters((await api<{ letters: Letter[] }>(`/api/recruitment/offers/${encodeURIComponent(row.id)}`)).letters);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not load the letter");
    }
  }

  const departments = options?.departments.filter((d) => !d.locationId || !form.locationId || d.locationId === form.locationId) ?? [];
  const needsReason = acting?.action === "decline" || acting?.action === "withdraw";
  const formValid = !!form.applicationId && Number(form.basicMonthly) > 0 && Number(form.ctcAnnual) > 0 && !!form.joiningDate && !!form.expiresOn;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Pills label="Offer status" value={filter} onChange={setFilter} options={FILTERS} />
        {data?.viewer.canManage && <button className="btn-primary" disabled={!options?.candidates.length} title={options?.candidates.length ? undefined : "No candidate at the interview stage"} onClick={() => { setForm(emptyOffer()); setFormError(null); setCreating(true); }}><Plus size={15} /> New offer</button>}
      </div>
      <ErrorNote message={error} />
      {loading && !data && <Spinner />}
      {data && (
        <Card title="Offers" subtitle="Approved offers get a letter; an accepted offer becomes the employee record">
          {data.offers.length === 0 ? <EmptyState title="No offers here" /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr><th className="py-2 pr-3">Candidate</th><th className="py-2 pr-3">Position</th><th className="py-2 pr-3">Pay</th><th className="py-2 pr-3">Dates</th><th className="py-2 pr-3">Status</th><th className="py-2" /></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.offers.map((row) => (
                    <tr key={row.id} className="align-top">
                      <td className="py-2 pr-3"><p className="font-medium text-slate-800">{row.candidate.name}</p><p className="text-xs text-slate-500">{row.candidate.email}</p></td>
                      <td className="py-2 pr-3 text-xs text-slate-600"><p className="font-medium text-slate-700">{row.designation ?? row.opening.title}</p><p>{[row.location, row.department].filter(Boolean).join(" · ") || "—"}</p>{row.structure && <p>{row.structure}</p>}</td>
                      <td className="py-2 pr-3 text-xs whitespace-nowrap"><p>CTC {row.ctcAnnual != null ? fmtMoney(row.ctcAnnual) : "—"} / yr</p><p className="text-slate-500">Basic {row.basicMonthly != null ? fmtMoney(row.basicMonthly) : "—"} / mo</p></td>
                      <td className="py-2 pr-3 text-xs whitespace-nowrap"><p>Joins {fmtDate(row.joiningDate)}</p><p className="text-slate-500">Expires {fmtDate(row.expiresOn)}</p></td>
                      <td className="py-2 pr-3">
                        <Badge tone={OFFER_TONE[row.status] ?? "slate"}>{row.statusLabel}</Badge>
                        {row.declineReason && <p className="mt-0.5 max-w-[180px] truncate text-xs text-slate-500" title={row.declineReason}>{row.declineReason}</p>}
                        {row.approval && <p className="mt-0.5"><Link href={`/approvals?id=${encodeURIComponent(row.approval.id)}`} className="text-xs font-medium text-brand-700 hover:underline">Open approval</Link></p>}
                        {row.employeeId && <p className="mt-0.5"><Link href="/employees" className="text-xs font-medium text-brand-700 hover:underline">Employee created</Link></p>}
                      </td>
                      <td className="py-2 text-right">
                        <div className="flex flex-wrap justify-end gap-1">
                          {row.letter && <button className="btn-secondary" onClick={() => showLetters(row)}><FileText size={14} /> Letter</button>}
                          {row.actions.map((action) => action === "convert"
                            ? <button key={action} className="btn-primary" onClick={() => { setFormError(null); setConverting(row); }}><UserCheck size={14} /> {ACTION_LABEL[action]}</button>
                            : <button key={action} className="btn-secondary" onClick={() => { setActing({ row, action }); setReason(""); setTemplateId(""); setFormError(null); }}>{ACTION_LABEL[action]}</button>)}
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

      <Modal wide open={creating} onClose={() => !busy && setCreating(false)} title="New offer">
        {options && (
          <div className="space-y-3 text-sm text-slate-600">
            <Field label="Candidate">
              <select className="input" value={form.applicationId} onChange={(e) => pickCandidate(e.target.value)}>
                <option value="">Choose…</option>
                {options.candidates.map((c) => <option key={c.id} value={c.id}>{c.candidateName} · {c.opening}</option>)}
              </select>
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Plant">
                <select className="input" value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value, departmentId: "" })}>
                  <option value="">—</option>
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
              <Field label="Salary structure" hint="Blank = the company default">
                <select className="input" value={form.structureId} onChange={(e) => setForm({ ...form, structureId: e.target.value })}>
                  <option value="">Company default</option>
                  {options.structures.map((s) => <option key={s.id} value={s.id}>{s.name}{s.isDefault ? " (default)" : ""}</option>)}
                </select>
              </Field>
              <Field label="Basic per month"><input className="input" type="number" min={0} step="0.01" value={form.basicMonthly} onChange={(e) => setForm({ ...form, basicMonthly: e.target.value })} /></Field>
              <Field label="CTC per year"><input className="input" type="number" min={0} step="1" value={form.ctcAnnual} onChange={(e) => setForm({ ...form, ctcAnnual: e.target.value })} /></Field>
              <Field label="Joining date"><input className="input" type="date" min={todayISO()} value={form.joiningDate} onChange={(e) => setForm({ ...form, joiningDate: e.target.value })} /></Field>
              <Field label="Offer valid until" hint="On or before the joining date"><input className="input" type="date" min={todayISO()} max={form.joiningDate || undefined} value={form.expiresOn} onChange={(e) => setForm({ ...form, expiresOn: e.target.value })} /></Field>
            </div>
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.submit} onChange={(e) => setForm({ ...form, submit: e.target.checked })} /> Send for approval now</label>
            <ErrorNote message={formError} />
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" onClick={() => setCreating(false)} disabled={busy}>Cancel</button>
              <button className="btn-primary" onClick={create} disabled={busy || !formValid}>{busy ? "Saving..." : form.submit ? "Send for approval" : "Save draft"}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!acting} onClose={() => !busy && setActing(null)} title={acting ? `${ACTION_LABEL[acting.action]}: ${acting.row.candidate.name}` : ""}>
        <div className="space-y-3 text-sm text-slate-600">
          {acting?.action === "accept" && <p>Record that {acting.row.candidate.name} accepted the offer. You can then convert it into the employee record.</p>}
          {acting?.action === "submit" && <p>The offer goes to its approvers. On approval the offer letter is issued.</p>}
          {acting?.action === "send" && (
            <>
              <p>Mark the offer letter as sent to the candidate.</p>
              {!!options?.templates.length && (
                <Field label="Reissue the letter from a template (optional)">
                  <select className="input" value={templateId} onChange={(e) => setTemplateId(e.target.value)}>
                    <option value="">Keep the letter issued on approval</option>
                    {options.templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                  </select>
                </Field>
              )}
            </>
          )}
          {needsReason && <Field label={acting?.action === "decline" ? "Why did the candidate decline?" : "Reason for withdrawing (at least 5 characters)"}><textarea className="input min-h-[70px]" value={reason} maxLength={1000} onChange={(e) => setReason(e.target.value)} /></Field>}
          <ErrorNote message={formError} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setActing(null)} disabled={busy}>Back</button>
            <button className="btn-primary" onClick={act} disabled={busy || (needsReason && reason.trim().length < (acting?.action === "decline" ? 3 : 5))}>{busy ? "Working..." : "Confirm"}</button>
          </div>
        </div>
      </Modal>

      {converting && <ConvertDialog offer={converting} onClose={() => setConverting(null)} onDone={async () => { setConverting(null); await reload(); }} />}

      <Modal wide open={!!letters} onClose={() => setLetters(null)} title="Offer letter">
        <div className="space-y-4">
          {letters?.map((letter) => (
            <div key={letter.id} className="rounded-lg border border-slate-200 p-3">
              <p className="text-xs text-slate-500">{letter.refNo} · issued {fmtDate(letter.issuedOn)}{letter.recipient ? ` · to ${letter.recipient}` : ""}</p>
              <p className="mt-1 text-sm font-semibold text-slate-800">{letter.subject}</p>
              <pre className="mt-2 whitespace-pre-wrap font-sans text-sm text-slate-700">{letter.body}</pre>
            </div>
          ))}
        </div>
      </Modal>
    </div>
  );
}

function ConvertDialog({ offer, onClose, onDone }: { offer: Offer; onClose: () => void; onDone: () => Promise<void> }) {
  const [first, ...rest] = offer.candidate.name.trim().split(/\s+/);
  const [form, setForm] = useState({
    employeeCode: "", firstName: first ?? "", lastName: rest.join(" "), email: offer.candidate.email, phone: offer.candidate.phone ?? "",
    dateOfJoining: offer.joiningDate.slice(0, 10), noticePeriodDays: "", probationEndsOn: "", createLogin: true,
    skillCategory: "", managerId: "", defaultShiftId: "",
  });
  // Pickers: managers the new employee may report to, and the shift types.
  const [managers, setManagers] = useState<{ id: string; employeeCode: string; firstName: string; lastName: string }[]>([]);
  const [shifts, setShifts] = useState<{ id: string; name: string }[]>([]);
  useEffect(() => {
    let live = true;
    api<{ employees: typeof managers }>("/api/employees?view=options&for=employees.edit").then((r) => { if (live) setManagers(r.employees); }).catch(() => undefined);
    api<{ shiftTypes: typeof shifts }>("/api/shifts").then((r) => { if (live) setShifts(r.shiftTypes ?? []); }).catch(() => undefined);
    return () => { live = false; };
  }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ employee: { id: string; employeeCode: string }; temporaryPassword?: string } | null>(null);

  async function convert() {
    setBusy(true);
    setError(null);
    try {
      const result = await post<{ employee: { id: string; employeeCode: string }; temporaryPassword?: string }>(`/api/recruitment/offers/${encodeURIComponent(offer.id)}/convert`, {
        employeeCode: form.employeeCode.trim(), firstName: form.firstName.trim(), lastName: form.lastName.trim(), email: form.email.trim(), phone: form.phone.trim() || null,
        dateOfJoining: form.dateOfJoining || null, noticePeriodDays: form.noticePeriodDays ? Number(form.noticePeriodDays) : null,
        probationEndsOn: form.probationEndsOn || null, createLogin: form.createLogin,
        skillCategory: form.skillCategory || null, managerId: form.managerId || null, defaultShiftId: form.defaultShiftId || null,
      });
      setCreated(result);
      toast.success(`Employee ${result.employee.employeeCode} created`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create the employee");
    }
    setBusy(false);
  }

  return (
    <Modal wide open onClose={() => (created ? void onDone() : !busy && onClose())} title={`Convert ${offer.candidate.name} to an employee`}>
      {created ? (
        <div className="space-y-3 text-sm text-slate-600">
          <p>Employee <span className="font-semibold text-slate-800">{created.employee.employeeCode}</span> was created from this offer, with the offered salary and structure.</p>
          {created.temporaryPassword && (
            <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">Temporary password (shown once): <code className="font-mono font-semibold">{created.temporaryPassword}</code></p>
          )}
          <div className="flex justify-end gap-2">
            <Link className="btn-secondary" href="/employees">Go to employees</Link>
            <button className="btn-primary" onClick={() => void onDone()}>Done</button>
          </div>
        </div>
      ) : (
        <div className="space-y-3 text-sm text-slate-600">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Employee code"><input className="input uppercase" value={form.employeeCode} maxLength={30} onChange={(e) => setForm({ ...form, employeeCode: e.target.value })} /></Field>
            <Field label="Date of joining"><input className="input" type="date" value={form.dateOfJoining} onChange={(e) => setForm({ ...form, dateOfJoining: e.target.value })} /></Field>
            <Field label="First name"><input className="input" value={form.firstName} maxLength={80} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></Field>
            <Field label="Last name"><input className="input" value={form.lastName} maxLength={80} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></Field>
            <Field label="Email"><input className="input" type="email" value={form.email} maxLength={200} onChange={(e) => setForm({ ...form, email: e.target.value })} /></Field>
            <Field label="Phone"><input className="input" value={form.phone} maxLength={30} onChange={(e) => setForm({ ...form, phone: e.target.value })} /></Field>
            <Field label="Notice period days (optional)"><input className="input" type="number" min={0} max={365} value={form.noticePeriodDays} onChange={(e) => setForm({ ...form, noticePeriodDays: e.target.value })} /></Field>
            <Field label="Probation ends on (optional)"><input className="input" type="date" value={form.probationEndsOn} onChange={(e) => setForm({ ...form, probationEndsOn: e.target.value })} /></Field>
            <Field label="Reports to (optional)">
              <select className="input" value={form.managerId} onChange={(e) => setForm({ ...form, managerId: e.target.value })}>
                <option value="">—</option>
                {managers.map((m) => <option key={m.id} value={m.id}>{m.firstName} {m.lastName} · {m.employeeCode}</option>)}
              </select>
            </Field>
            <Field label="Default shift (optional)">
              <select className="input" value={form.defaultShiftId} onChange={(e) => setForm({ ...form, defaultShiftId: e.target.value })}>
                <option value="">—</option>
                {shifts.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </Field>
            <Field label="Skill category (minimum wage)" hint="Matched with the plant's industry and zone in the published minimum-wage rule">
              <select className="input" value={form.skillCategory} onChange={(e) => setForm({ ...form, skillCategory: e.target.value })}>
                <option value="">Not set</option>
                {SKILL_CATEGORIES.map((c) => <option key={c} value={c}>{SKILL_LABELS[c]}</option>)}
              </select>
            </Field>
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={form.createLogin} onChange={(e) => setForm({ ...form, createLogin: e.target.checked })} /> Create a login with a temporary password</label>
          <p className="text-xs text-slate-500">Plant, department, designation, structure and basic come from the offer. Add bank and statutory details on the employee record afterwards.</p>
          <ErrorNote message={error} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={onClose} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={convert} disabled={busy || !form.employeeCode.trim() || !form.firstName.trim() || !form.lastName.trim() || !form.email.includes("@")}>{busy ? "Creating..." : "Create employee"}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
