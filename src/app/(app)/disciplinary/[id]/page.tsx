"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ArrowLeft, CheckCircle2, Circle, ExternalLink, FileText } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner } from "@/components/ui";
import { fmtDate, fmtInstantDate, todayISO } from "@/lib/utils";
import { statusTone } from "../tone";

type Access = "FULL" | "SUBJECT" | "RAISER";
interface EventRow { id: string; kind: string; label: string; on: string; note: string | null; letterId: string | null; documentId: string | null; by?: string | null; visibleToEmployee?: boolean }
interface LetterRow { id: string; kind: string; refNo: string; subject: string; issuedOn: string }
interface AppealRow { id: string; filedOn: string; grounds: string; status: string; decision: string | null; newAction: string | null; decidedOn: string | null }
interface CaseView {
  id: string; caseNo: string; category: string; incidentDate: string; status: string; statusLabel: string; access: Access;
  employee: { id: string; employeeCode: string; name: string; designation: string | null; department: string | null; plant: string | null };
  action: string | null; actionLabel: string | null; actionFrom?: string | null; actionTo?: string | null; fineAmount?: string | null;
  severity?: string; description?: string; witnesses?: { name: string; statement?: string | null }[];
  events?: EventRow[]; letters?: LetterRow[]; appeals?: AppealRow[];
  replyBy?: string | null; appealBy?: string | null; canReply?: boolean; canAppeal?: boolean; appealOpen?: boolean;
  proposedAction?: string | null; proposedTerms?: { actionFrom: string | null; actionTo: string | null; fineAmount: string | null } | null;
  decisionNote?: string | null; decidedBy?: string | null; createdBy?: string | null; approvalRequestId?: string | null;
  naturalJustice?: { showCauseIssued: boolean; showCauseOn: string | null; replyBy: string | null; replyReceived: boolean; windowElapsed: boolean; satisfied: boolean };
  nextStep?: { label: string; href: string } | null;
}
interface Detail {
  case: CaseView;
  approvals?: { id: string; status: string; createdAt: string; title: string; requestedBy: string | null; actions: { decision: string; comment: string | null; createdAt: string; by: string | null }[] }[];
  templates?: { id: string; kind: string; name: string }[];
  viewer: { access: Access; canManage: boolean; canWithdraw: boolean; canDecideAppeal: boolean };
}

const ACTIONS = [
  ["NONE", "No action"], ["VERBAL_WARNING", "Verbal warning"], ["WRITTEN_WARNING", "Written warning"], ["FINE", "Fine"],
  ["SUSPENSION", "Suspension"], ["DEMOTION", "Demotion"], ["TERMINATION", "Termination"],
] as const;
const actionLabel = (value: string | null | undefined) => ACTIONS.find(([v]) => v === value)?.[1] ?? value ?? "-";
type DialogKind = "show_cause" | "extend_reply" | "reply" | "note" | "propose" | "appeal" | "decide_appeal" | "close" | "withdraw";

export default function DisciplinaryCasePage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [dialog, setDialog] = useState<DialogKind | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Detail>(`/api/disciplinary/${encodeURIComponent(id)}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  if (error && !data) return <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>;
  if (!data) return <Spinner />;
  const c = data.case;
  const v = data.viewer;
  const working = ["OPEN", "SHOW_CAUSE", "ENQUIRY"].includes(c.status);
  const done = async (text: string, fineWarning: string | null = null) => { setDialog(null); setMessage(text); setWarning(fineWarning); await load(); };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <Link href="/disciplinary" className="btn-secondary !px-2.5" aria-label="Back to cases"><ArrowLeft size={15} /></Link>
          <div>
            <h1 className="text-xl font-bold text-slate-800">Case {c.caseNo}</h1>
            <p className="text-sm text-slate-500">{c.employee.name} ({c.employee.employeeCode}) · {c.employee.designation ?? "-"} · {c.employee.plant ?? "No plant"}</p>
          </div>
        </div>
        <Badge tone={statusTone(c.status)}>{c.statusLabel}</Badge>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}
      {warning && <p role="alert" className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">{warning}</p>}
      {c.nextStep && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span>{c.nextStep.label}. This case does not exit the employee.</span>
          <Link className="btn-secondary !py-1" href={c.nextStep.href}><ExternalLink size={13} /> Separations</Link>
        </div>
      )}

      {/* Actions */}
      <div className="flex flex-wrap gap-2">
        {v.canManage && working && <button className="btn-primary" onClick={() => setDialog("show_cause")}>Issue show-cause</button>}
        {v.canManage && working && c.naturalJustice?.showCauseIssued && <button className="btn-secondary" onClick={() => setDialog("extend_reply")}>Extend reply date</button>}
        {v.canManage && (c.status === "SHOW_CAUSE" || c.status === "ENQUIRY") && <button className="btn-secondary" onClick={() => setDialog("reply")}>Record reply</button>}
        {v.canManage && !["CLOSED", "WITHDRAWN"].includes(c.status) && <button className="btn-secondary" onClick={() => setDialog("note")}>Add note / enquiry / hearing</button>}
        {v.canManage && working && <button className="btn-secondary" onClick={() => setDialog("propose")}>Propose action</button>}
        {v.canDecideAppeal && <button className="btn-primary" onClick={() => setDialog("decide_appeal")}>Decide appeal</button>}
        {v.canManage && c.status === "DECIDED" && <button className="btn-secondary" onClick={() => setDialog("close")}>Close case</button>}
        {v.canWithdraw && working && <button className="btn-danger" onClick={() => setDialog("withdraw")}>Withdraw</button>}
        {c.canReply && <button className="btn-primary" onClick={() => setDialog("reply")}>Send my reply</button>}
        {c.canAppeal && <button className="btn-primary" onClick={() => setDialog("appeal")}>Appeal this decision</button>}
      </div>

      <div className="grid gap-5 lg:grid-cols-3">
        <div className="space-y-5 lg:col-span-2">
          <Card title="Case">
            <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
              <Item label="Category">{c.category}</Item>
              {c.severity && <Item label="Severity">{c.severity}</Item>}
              <Item label="Incident date">{fmtDate(c.incidentDate)}</Item>
              {c.createdBy && <Item label="Raised by">{c.createdBy}</Item>}
              {c.actionLabel && <Item label="Action">{c.actionLabel}{c.actionFrom ? ` from ${fmtDate(c.actionFrom)}` : ""}{c.actionTo ? ` to ${fmtDate(c.actionTo)}` : ""}{c.fineAmount ? ` · fine ${c.fineAmount} (recovered from wages by payroll within the pay policy's cap)` : ""}</Item>}
              {c.proposedAction && <Item label="Proposed (awaiting approval)">{actionLabel(c.proposedAction)}{c.proposedTerms?.fineAmount ? ` · ${c.proposedTerms.fineAmount}` : ""}{c.proposedTerms?.actionFrom ? ` · ${fmtDate(c.proposedTerms.actionFrom)}` : ""}{c.proposedTerms?.actionTo ? ` to ${fmtDate(c.proposedTerms.actionTo)}` : ""}</Item>}
              {c.decidedBy && <Item label="Decided by">{c.decidedBy}</Item>}
              {c.replyBy && <Item label="Reply by">{fmtDate(c.replyBy)}</Item>}
              {c.appealBy && <Item label="Appeal by">{fmtDate(c.appealBy)}</Item>}
            </dl>
            {c.description && (
              <div className="mt-3">
                <p className="text-xs font-medium text-slate-500">What happened (internal)</p>
                <p className="whitespace-pre-wrap text-sm text-slate-700">{c.description}</p>
              </div>
            )}
            {c.decisionNote && (
              <div className="mt-3">
                <p className="text-xs font-medium text-slate-500">Reasons for the decision</p>
                <p className="whitespace-pre-wrap text-sm text-slate-700">{c.decisionNote}</p>
              </div>
            )}
            {!!c.witnesses?.length && (
              <div className="mt-3">
                <p className="text-xs font-medium text-slate-500">Witnesses (internal)</p>
                <ul className="list-disc pl-5 text-sm text-slate-700">
                  {c.witnesses.map((w, i) => <li key={i}><span className="font-medium">{w.name}</span>{w.statement ? `: ${w.statement}` : ""}</li>)}
                </ul>
              </div>
            )}
          </Card>

          {c.events && (
            <Card title="Timeline" subtitle={c.access === "FULL" ? "Entries marked 'employee sees' are visible to the employee; notes are internal." : undefined}>
              {c.events.length === 0 ? <EmptyState title="Nothing recorded yet" /> : (
                <ol className="space-y-3">
                  {c.events.map((e) => (
                    <li key={e.id} className="border-l-2 border-slate-200 pl-3">
                      <div className="flex flex-wrap items-center gap-2 text-sm">
                        <span className="font-medium text-slate-800">{e.label}</span>
                        <span className="text-xs text-slate-500">{fmtDate(e.on)}</span>
                        {e.by && <span className="text-xs text-slate-400">by {e.by}</span>}
                        {c.access === "FULL" && (e.visibleToEmployee ? <Badge tone="blue">employee sees</Badge> : <Badge>internal</Badge>)}
                      </div>
                      {e.note && <p className="mt-0.5 whitespace-pre-wrap text-sm text-slate-600">{e.note}</p>}
                      {e.letterId && <Link className="mt-1 inline-flex items-center gap-1 text-xs text-brand-700 hover:underline" href={`/letters/${e.letterId}`}><FileText size={12} /> View letter</Link>}
                      {e.documentId && <p className="text-xs text-slate-500">Document attached (employee documents)</p>}
                    </li>
                  ))}
                </ol>
              )}
            </Card>
          )}
        </div>

        <div className="space-y-5">
          {c.naturalJustice && (
            <Card title="Show-cause steps" subtitle="Needed before any action other than no action or a verbal warning">
              <ul className="space-y-1.5 text-sm">
                <Check ok={c.naturalJustice.showCauseIssued}>Show-cause issued{c.naturalJustice.showCauseOn ? ` on ${fmtDate(c.naturalJustice.showCauseOn)}` : ""}</Check>
                <Check ok={c.naturalJustice.replyReceived}>Reply recorded</Check>
                <Check ok={c.naturalJustice.windowElapsed}>Reply date passed{c.naturalJustice.replyBy ? ` (${fmtDate(c.naturalJustice.replyBy)})` : ""}</Check>
              </ul>
              <p className={`mt-2 text-xs ${c.naturalJustice.satisfied ? "text-emerald-700" : "text-amber-700"}`}>{c.naturalJustice.satisfied ? "Any action may be proposed." : "Only no action or a verbal warning may be proposed now."}</p>
            </Card>
          )}

          {c.letters && (
            <Card title="Letters">
              {c.letters.length === 0 ? <p className="text-sm text-slate-500">No letters issued.</p> : (
                <ul className="space-y-2 text-sm">
                  {c.letters.map((l) => (
                    <li key={l.id}>
                      <Link className="font-medium text-brand-700 hover:underline" href={`/letters/${l.id}`}>{l.refNo}</Link>
                      <p className="text-xs text-slate-500">{l.subject} · {fmtDate(l.issuedOn)}</p>
                    </li>
                  ))}
                </ul>
              )}
            </Card>
          )}

          {!!c.appeals?.length && (
            <Card title="Appeal">
              {c.appeals.map((a) => (
                <div key={a.id} className="space-y-1 text-sm">
                  <p><Badge tone={a.status === "PENDING" ? "amber" : a.status === "REJECTED" ? "red" : "green"}>{a.status}</Badge> <span className="text-xs text-slate-500">filed {fmtDate(a.filedOn)}</span></p>
                  <p className="whitespace-pre-wrap text-slate-700">{a.grounds}</p>
                  {a.decision && <p className="whitespace-pre-wrap text-slate-600">Decision ({fmtDate(a.decidedOn)}): {a.decision}{a.newAction ? ` · now ${actionLabel(a.newAction)}` : ""}</p>}
                </div>
              ))}
            </Card>
          )}

          {!!data.approvals?.length && (
            <Card title="Approvals">
              <ul className="space-y-2 text-xs text-slate-600">
                {data.approvals.map((a) => (
                  <li key={a.id}>
                    <p><Badge tone={a.status === "APPROVED" ? "green" : a.status === "PENDING" ? "amber" : "slate"}>{a.status}</Badge> {a.title}</p>
                    <p className="text-slate-400">{fmtInstantDate(a.createdAt)}{a.requestedBy ? ` · ${a.requestedBy}` : ""}</p>
                    {a.actions.map((x, i) => <p key={i}>{x.decision} by {x.by ?? "-"}{x.comment ? `: ${x.comment}` : ""}</p>)}
                    {a.status === "PENDING" && <Link className="text-brand-700 hover:underline" href={`/approvals?id=${a.id}`}>Open approval</Link>}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      </div>

      {dialog && <ActionDialog kind={dialog} detail={data} onClose={() => setDialog(null)} onDone={done} />}
    </div>
  );
}

function Item({ label, children }: { label: string; children: ReactNode }) {
  return <div><dt className="text-xs text-slate-500">{label}</dt><dd className="text-slate-800">{children}</dd></div>;
}

function Check({ ok, children }: { ok: boolean; children: ReactNode }) {
  return <li className="flex items-center gap-2">{ok ? <CheckCircle2 size={15} className="text-emerald-600" aria-label="done" /> : <Circle size={15} className="text-slate-300" aria-label="not yet" />}{children}</li>;
}

const TITLES: Record<DialogKind, string> = {
  show_cause: "Issue show-cause notice", extend_reply: "Extend the reply date", reply: "Reply to the show-cause notice", note: "Add to the record",
  propose: "Propose an action", appeal: "Appeal the decision", decide_appeal: "Decide the appeal", close: "Close the case", withdraw: "Withdraw the case",
};

function ActionDialog({ kind, detail, onClose, onDone }: { kind: DialogKind; detail: Detail; onClose: () => void; onDone: (message: string, warning?: string | null) => void }) {
  const c = detail.case;
  const [form, setForm] = useState<Record<string, string>>({ replyDays: "7", appealDays: "15", kind: "NOTE", proposed: "WRITTEN_WARNING", outcome: "REJECTED", on: todayISO() });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (key: string) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [key]: e.target.value }));
  const templates = (detail.templates ?? []).filter((t) => t.kind === (kind === "decide_appeal" ? "APPEAL_DECISION" : "SHOW_CAUSE"));
  const manager = detail.viewer.canManage;
  const opt = (key: string) => (form[key]?.trim() ? form[key].trim() : undefined);
  const num = (key: string) => (form[key]?.trim() ? Number(form[key]) : undefined);

  function payload(): Record<string, unknown> {
    switch (kind) {
      case "show_cause": return { action: kind, allegation: opt("allegation"), replyDays: num("replyDays"), templateId: opt("templateId") };
      case "extend_reply": return { action: kind, replyBy: form.replyBy };
      case "reply": return { action: kind, text: form.text, ...(manager ? { on: opt("on") } : {}) };
      case "note": return { action: kind, kind: form.kind, note: form.note, on: opt("on") };
      case "propose": return { action: kind, proposed: form.proposed, note: form.note, actionFrom: opt("actionFrom"), actionTo: form.proposed === "SUSPENSION" ? opt("actionTo") : undefined, fineAmount: form.proposed === "FINE" ? num("fineAmount") : undefined, appealDays: num("appealDays") };
      case "appeal": return { action: kind, grounds: form.grounds };
      case "decide_appeal": return {
        action: kind, outcome: form.outcome, decision: form.decision, templateId: opt("templateId"),
        ...(form.outcome === "MODIFIED" ? { newAction: opt("newAction"), actionFrom: opt("actionFrom"), actionTo: form.newAction === "SUSPENSION" ? opt("actionTo") : undefined, fineAmount: form.newAction === "FINE" ? num("fineAmount") : undefined } : {}),
      };
      case "close": return { action: kind, note: opt("note") };
      case "withdraw": return { action: kind, reason: form.reason };
    }
  }

  async function submit() {
    setBusy(true); setError(null);
    try {
      const result = await post<{ warning?: string | null }>(`/api/disciplinary/${encodeURIComponent(c.id)}`, payload());
      onDone(kind === "propose" ? "Action sent for approval. Nothing changes until it is approved." : kind === "show_cause" ? "Show-cause notice issued and the employee notified." : "Saved.", result?.warning ?? null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Request failed");
    } finally {
      setBusy(false);
    }
  }

  const suspension = (key: "proposed" | "newAction") => form[key] === "SUSPENSION";
  const fine = (key: "proposed" | "newAction") => form[key] === "FINE";
  const terms = (key: "proposed" | "newAction") => (
    <>
      {(suspension(key) || form[key] === "DEMOTION" || form[key] === "TERMINATION") && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={suspension(key) ? "Suspended from" : "Effective from (optional)"}><input type="date" className="input" value={form.actionFrom ?? ""} onChange={set("actionFrom")} /></Field>
          {suspension(key) && <Field label="Suspended to"><input type="date" className="input" value={form.actionTo ?? ""} onChange={set("actionTo")} /></Field>}
        </div>
      )}
      {fine(key) && <Field label="Fine amount" hint="Payroll recovers it from wages in instalments within the pay policy's cap; you are warned if it exceeds the cap."><input type="number" min="0.01" step="0.01" className="input" value={form.fineAmount ?? ""} onChange={set("fineAmount")} /></Field>}
      {form[key] === "TERMINATION" && <p className="rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-900">Approval records the decision and issues the letter. The exit itself is done afterwards through Separations (type Termination).</p>}
    </>
  );

  return (
    <Modal open onClose={onClose} title={TITLES[kind]} wide={kind === "propose" || kind === "show_cause" || kind === "decide_appeal"}>
      <div className="space-y-3 text-sm">
        {kind === "show_cause" && (
          <>
            <Field label="Allegation as put to the employee" hint="Shown in the letter and to the employee. Leave blank to use the case description."><textarea className="input min-h-[90px]" value={form.allegation ?? ""} onChange={set("allegation")} maxLength={4000} /></Field>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Reply window (days)" hint="Company practice; default 7. Follow your standing orders."><input type="number" min={1} max={90} className="input" value={form.replyDays} onChange={set("replyDays")} /></Field>
              <Field label="Template">
                <select className="input" value={form.templateId ?? ""} onChange={set("templateId")}>
                  <option value="">{templates.length ? "First active template" : "Built-in wording"}</option>
                  {templates.length > 0 && <option value="builtin">Built-in wording</option>}
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </Field>
            </div>
          </>
        )}
        {kind === "extend_reply" && <Field label="New reply date"><input type="date" className="input" min={todayISO()} value={form.replyBy ?? ""} onChange={set("replyBy")} /></Field>}
        {kind === "reply" && (
          <>
            {manager && <Field label="Received on"><input type="date" className="input" max={todayISO()} value={form.on} onChange={set("on")} /></Field>}
            <Field label={manager ? "Reply (as received)" : "Your reply"}><textarea className="input min-h-[120px]" value={form.text ?? ""} onChange={set("text")} maxLength={8000} /></Field>
          </>
        )}
        {kind === "note" && (
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Type">
                <select className="input" value={form.kind} onChange={set("kind")}>
                  <option value="NOTE">Internal note</option><option value="ENQUIRY">Enquiry record</option><option value="HEARING">Hearing</option>
                </select>
              </Field>
              <Field label="Date"><input type="date" className="input" value={form.on} onChange={set("on")} /></Field>
            </div>
            <Field label="Note" hint={form.kind === "HEARING" ? "The employee is told the hearing date, never this note." : "Internal: never shown to the employee."}><textarea className="input min-h-[100px]" value={form.note ?? ""} onChange={set("note")} maxLength={8000} /></Field>
          </>
        )}
        {kind === "propose" && (
          <>
            {!c.naturalJustice?.satisfied && <p className="rounded-md bg-amber-50 px-2 py-1.5 text-xs text-amber-900">The show-cause steps are not complete: only no action or a verbal warning can be proposed.</p>}
            <Field label="Action">
              <select className="input" value={form.proposed} onChange={set("proposed")}>
                {ACTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </Field>
            {terms("proposed")}
            <Field label="Reasons" hint="Used in the decision letter unless the approver adds their own comment."><textarea className="input min-h-[90px]" value={form.note ?? ""} onChange={set("note")} maxLength={4000} /></Field>
            <Field label="Appeal window (days after the decision)" hint="Company practice; default 15."><input type="number" min={1} max={90} className="input" value={form.appealDays} onChange={set("appealDays")} /></Field>
          </>
        )}
        {kind === "appeal" && (
          <>
            <p className="text-slate-600">You may appeal once{c.appealBy ? `, until ${fmtDate(c.appealBy)}` : ""}. Someone other than the original decision-maker will decide it.</p>
            <Field label="Grounds of appeal"><textarea className="input min-h-[120px]" value={form.grounds ?? ""} onChange={set("grounds")} maxLength={8000} /></Field>
          </>
        )}
        {kind === "decide_appeal" && (
          <>
            <Field label="Outcome">
              <select className="input" value={form.outcome} onChange={set("outcome")}>
                <option value="REJECTED">Rejected: the action stands</option>
                <option value="MODIFIED">Modified: reduce the action</option>
                <option value="UPHELD">Upheld: set the action aside</option>
              </select>
            </Field>
            {form.outcome === "MODIFIED" && (
              <>
                <Field label="New action" hint={`Must be lesser than ${actionLabel(c.action)}`}>
                  <select className="input" value={form.newAction ?? ""} onChange={set("newAction")}>
                    <option value="">Choose...</option>
                    {ACTIONS.filter(([value]) => ACTIONS.findIndex(([x]) => x === value) < ACTIONS.findIndex(([x]) => x === c.action)).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                  </select>
                </Field>
                {terms("newAction")}
              </>
            )}
            <Field label="Reasons"><textarea className="input min-h-[90px]" value={form.decision ?? ""} onChange={set("decision")} maxLength={4000} /></Field>
            {templates.length > 0 && (
              <Field label="Template">
                <select className="input" value={form.templateId ?? ""} onChange={set("templateId")}>
                  <option value="">First active template</option>
                  <option value="builtin">Built-in wording</option>
                  {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                </select>
              </Field>
            )}
          </>
        )}
        {kind === "close" && <Field label="Closing note (optional)"><textarea className="input min-h-[70px]" value={form.note ?? ""} onChange={set("note")} maxLength={2000} /></Field>}
        {kind === "withdraw" && <Field label="Reason"><textarea className="input min-h-[70px]" value={form.reason ?? ""} onChange={set("reason")} maxLength={2000} /></Field>}

        {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className={kind === "withdraw" ? "btn-danger" : "btn-primary"} disabled={busy} onClick={submit}>{kind === "propose" ? "Send for approval" : "Save"}</button>
        </div>
      </div>
    </Modal>
  );
}
