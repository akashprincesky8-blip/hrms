"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, CopyPlus, Plus, ScrollText } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate, fmtInstantDate, todayISO } from "@/lib/utils";
import { KIND_META, RULE_KINDS, RULE_STATUSES, STATE_SUGGESTIONS, type RuleKind } from "@/lib/statutory-rules";
import { PayloadView, RuleForm, draftBody, emptyDraft, toRaw, type RuleDraft } from "./rule-form";

interface Rule {
  id: string;
  kind: RuleKind;
  state: string | null;
  effectiveFrom: string;
  effectiveTo: string | null;
  payloadJson: Record<string, unknown>;
  sourceRef: string;
  notes: string | null;
  status: (typeof RULE_STATUSES)[number];
  version: number;
  supersedesId: string | null;
  createdById: string;
  reviewedById: string | null;
  reviewedAt: string | null;
  publishedById: string | null;
  publishedAt: string | null;
  createdAt: string;
}
interface Group { kind: RuleKind; state: string | null; rules: Rule[] }
interface ListResponse { groups: Group[]; people: Record<string, string>; me: { id: string; role: string; canPublish?: boolean } }

type Action = "review" | "reopen" | "discard" | "publish" | "retire" | "new-version";
interface Pending { action: Action; rule: Rule }

const STATUS_TONE = { DRAFT: "amber", REVIEWED: "blue", PUBLISHED: "green", RETIRED: "slate" } as const;
const BAR = { DRAFT: "bg-amber-300", REVIEWED: "bg-sky-400", PUBLISHED: "bg-emerald-500", RETIRED: "bg-slate-300" } as const;
const STATUS_LABEL = { DRAFT: "Draft", REVIEWED: "Reviewed", PUBLISHED: "Published", RETIRED: "Retired" } as const;
const NOTICE = "Values are entered from the official notification. The system does not fetch legal updates automatically.";
const DAY = 86_400_000;

const day = (iso: string) => iso.slice(0, 10);
const stateName = (code: string | null) => code === null ? "Central (all states)" : `${STATE_SUGGESTIONS.find((s) => s.code === code)?.name ?? code} (${code})`;
const safeUrl = (s: string) => { try { const u = new URL(s.trim()); return ["http:", "https:"].includes(u.protocol) ? u.href : null; } catch { return null; } };

/** A source reference with only its http(s) links clickable ("GSR 123 dated ... https://..." stays text plus one link). */
function SourceRef({ text }: { text: string }) {
  const parts = text.split(/(https?:\/\/[^\s<>"]+)/g);
  return (
    <>
      {parts.map((part, i) => {
        const url = i % 2 === 1 ? safeUrl(part.replace(/[.,;:)\]]+$/, "")) : null;
        if (!url) return <span key={i}>{part}</span>;
        const trail = part.slice(part.replace(/[.,;:)\]]+$/, "").length);
        return <span key={i}><a className="text-brand-700 underline" href={url} target="_blank" rel="noopener noreferrer">{part.slice(0, part.length - trail.length)}</a>{trail}</span>;
      })}
    </>
  );
}

const CONFIRM: Record<Action, { title: string; verb: string; body: string }> = {
  review: { title: "Mark as reviewed", verb: "Mark reviewed", body: "Confirm you have compared every value and the effective dates with the cited notification." },
  reopen: { title: "Send back to draft", verb: "Send back", body: "The review is cleared and the author can edit the rule again." },
  discard: { title: "Discard draft", verb: "Discard", body: "The draft is deleted. This is recorded in the audit log." },
  publish: { title: "Publish rule", verb: "Publish", body: "Payroll will use this rule from its effective date. An earlier published version of the same rule is closed the day before. Published rules cannot be edited; corrections need a new version. An income tax rule can be published during the year: payroll keeps the tax already deducted and spreads the difference over the remaining months." },
  retire: { title: "Retire rule", verb: "Retire", body: "Give a last day to stop the rule after that date, or leave it blank to withdraw the rule completely. Processed payroll months cannot be changed." },
  "new-version": { title: "New version", verb: "Create draft", body: "Copies this rule into a new draft that you can edit, review and publish." },
};

export default function CompliancePage() {
  const [data, setData] = useState<ListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState({ kind: "", status: "", state: "", on: "" });
  const [draft, setDraft] = useState<RuleDraft | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [extra, setExtra] = useState({ reason: "", lastDay: "", effectiveFrom: "", sourceRef: "", note: "" });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const q = new URLSearchParams(Object.entries(filters).filter(([, v]) => v));
    try {
      setData(await api<ListResponse>(`/api/compliance/rules?${q}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load rules");
    }
  }, [filters]);
  useEffect(() => { void load(); }, [load]);

  const people = data?.people ?? {};
  const me = data?.me;
  const who = (id: string | null) => (id ? people[id] ?? "another user" : "—");

  async function saveDraft() {
    if (!draft) return;
    const checked = draftBody(draft);
    if ("error" in checked) { setFormError(checked.error); return; }
    setBusy(true); setFormError(null);
    try {
      if (draft.id) {
        // Kind and state are fixed once drafted; the server ignores them on edit.
        await patch("/api/compliance/rules", { ...checked.body, action: "edit", id: draft.id });
      } else {
        await post("/api/compliance/rules", checked.body);
      }
      toast.success(draft.id ? "Draft updated" : "Draft saved. Ask a colleague to review it.");
      setDraft(null);
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Could not save");
    } finally { setBusy(false); }
  }

  function openEdit(rule: Rule) {
    setFormError(null);
    setDraft({
      id: rule.id, kind: rule.kind, state: rule.state ?? "", effectiveFrom: day(rule.effectiveFrom), effectiveTo: rule.effectiveTo ? day(rule.effectiveTo) : "",
      sourceRef: rule.sourceRef, notes: rule.notes ?? "", raw: toRaw(KIND_META[rule.kind].fields, rule.payloadJson),
    });
  }

  function ask(action: Action, rule: Rule) {
    setExtra({ reason: "", lastDay: "", effectiveFrom: "", sourceRef: "", note: "" });
    setPending({ action, rule });
  }

  async function confirm() {
    if (!pending) return;
    const { action, rule } = pending;
    const body: Record<string, unknown> = { action, id: rule.id };
    if (action === "retire" || action === "reopen") body.reason = extra.reason;
    if (action === "retire") body.lastDay = extra.lastDay || null;
    if (action === "review" && extra.note.trim()) body.note = extra.note;
    if (action === "new-version") {
      if (extra.effectiveFrom) body.effectiveFrom = extra.effectiveFrom;
      if (extra.sourceRef.trim()) body.sourceRef = extra.sourceRef;
    }
    setBusy(true);
    try {
      const res = await patch<{ rule: Rule | null }>("/api/compliance/rules", body);
      toast.success(`${CONFIRM[action].title}: done`);
      setPending(null);
      await load();
      if (action === "new-version" && res.rule) openEdit(res.rule);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    } finally { setBusy(false); }
  }

  const today = todayISO();

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><ScrollText size={20} /> Statutory rules</h1>
          <p className="text-sm text-slate-500">PF, ESI, PT, LWF, minimum wages, bonus, gratuity and overtime, by effective date</p>
        </div>
        <button className="btn-primary" onClick={() => { setFormError(null); setDraft(emptyDraft("PF")); }}>
          <Plus size={15} /> New rule
        </button>
      </div>

      <div role="note" className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
        <span>{NOTICE} Every rule needs a second person to review it and an administrator to publish it.</span>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <Field label="Rule type">
          <select className="input w-56" value={filters.kind} onChange={(e) => setFilters({ ...filters, kind: e.target.value })}>
            <option value="">All types</option>
            {RULE_KINDS.map((k) => <option key={k} value={k}>{KIND_META[k].label}</option>)}
          </select>
        </Field>
        <Field label="Status">
          <select className="input w-40" value={filters.status} onChange={(e) => setFilters({ ...filters, status: e.target.value })}>
            <option value="">Any status</option>
            {RULE_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
          </select>
        </Field>
        <Field label="State">
          <select className="input w-56" value={filters.state} onChange={(e) => setFilters({ ...filters, state: e.target.value })}>
            <option value="">All</option>
            <option value="CENTRAL">Central only</option>
            {STATE_SUGGESTIONS.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}
          </select>
        </Field>
        <Field label="In force on">
          <input type="date" className="input w-44" value={filters.on} onChange={(e) => setFilters({ ...filters, on: e.target.value })} />
        </Field>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {!data && !error && <Spinner />}
      {data && data.groups.length === 0 && (
        <Card><EmptyState title="No statutory rules yet" hint="Add a rule from the official notification, then have a colleague review it." /></Card>
      )}

      {data?.groups.map((group) => (
        <Card key={`${group.kind}|${group.state ?? ""}`} title={`${KIND_META[group.kind].label} · ${stateName(group.state)}`} subtitle={KIND_META[group.kind].summary}
          action={<InForce group={group} today={today} />}>
          <Timeline rules={group.rules} today={today} />
          <ul className="mt-4 divide-y divide-slate-100">
            {[...group.rules].reverse().map((rule) => (
              <li key={rule.id} className="py-3">
                <details>
                  <summary className="flex cursor-pointer flex-wrap items-center gap-2 text-sm">
                    <span className="font-semibold text-slate-800">v{rule.version}</span>
                    <Badge tone={STATUS_TONE[rule.status]}>{STATUS_LABEL[rule.status]}</Badge>
                    <span className="text-slate-600">{fmtDate(rule.effectiveFrom)} → {rule.effectiveTo ? fmtDate(rule.effectiveTo) : "no end date"}</span>
                    {rule.supersedesId && <span className="text-xs text-slate-400">replaces v{group.rules.find((r) => r.id === rule.supersedesId)?.version ?? "?"}</span>}
                    <span className="ml-auto truncate text-xs text-slate-500" title={rule.sourceRef}>{rule.sourceRef}</span>
                  </summary>
                  <div className="mt-3 space-y-3 rounded-lg bg-slate-50/70 p-3">
                    <PayloadView specs={KIND_META[rule.kind].fields} payload={rule.payloadJson} />
                    <p className="break-words text-sm"><span className="text-slate-500">Source: </span>
                      <SourceRef text={rule.sourceRef} />
                    </p>
                    {rule.notes && <p className="whitespace-pre-wrap text-sm text-slate-600">{rule.notes}</p>}
                    <p className="text-xs text-slate-500">
                      Entered by {who(rule.createdById)} on {fmtInstantDate(rule.createdAt)}
                      {rule.reviewedById && <> · reviewed by {who(rule.reviewedById)} on {fmtInstantDate(rule.reviewedAt)}</>}
                      {rule.publishedById && <> · published by {who(rule.publishedById)} on {fmtInstantDate(rule.publishedAt)}</>}
                    </p>
                    {me && <Actions rule={rule} me={me} onEdit={() => openEdit(rule)} onAsk={(a) => ask(a, rule)} />}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </Card>
      ))}

      <Modal open={!!draft} onClose={() => !busy && setDraft(null)} title={draft?.id ? "Edit draft rule" : "New statutory rule"} wide>
        {draft && (
          <div className="space-y-4">
            <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">{NOTICE}</p>
            <RuleForm draft={draft} onChange={setDraft} editing={!!draft.id} />
            {formError && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{formError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setDraft(null)}>Cancel</button>
              <button type="button" className="btn-primary" disabled={busy} onClick={saveDraft}>{busy ? "Saving…" : "Save draft"}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!pending} onClose={() => !busy && setPending(null)} title={pending ? `${CONFIRM[pending.action].title}: ${KIND_META[pending.rule.kind].short} v${pending.rule.version}` : ""}>
        {pending && (
          <div className="space-y-3">
            <p className="text-sm text-slate-600">{CONFIRM[pending.action].body}</p>
            <p className="text-xs text-slate-500">{stateName(pending.rule.state)} · {fmtDate(pending.rule.effectiveFrom)} → {pending.rule.effectiveTo ? fmtDate(pending.rule.effectiveTo) : "no end date"} · {pending.rule.sourceRef}</p>
            {pending.action === "review" && (
              <Field label="Review note (optional)"><input className="input" maxLength={500} value={extra.note} onChange={(e) => setExtra({ ...extra, note: e.target.value })} /></Field>
            )}
            {(pending.action === "retire" || pending.action === "reopen") && (
              <Field label="Reason *" hint="At least 5 characters"><input className="input" maxLength={500} value={extra.reason} onChange={(e) => setExtra({ ...extra, reason: e.target.value })} /></Field>
            )}
            {pending.action === "retire" && (
              <Field label="Last day the rule applies (optional)" hint="Blank = withdraw the rule for its whole period">
                <input type="date" className="input" value={extra.lastDay} onChange={(e) => setExtra({ ...extra, lastDay: e.target.value })} />
              </Field>
            )}
            {pending.action === "new-version" && (
              <>
                <Field label="New effective from" hint="Blank = same date (a correction that replaces this version)">
                  <input type="date" className="input" value={extra.effectiveFrom} onChange={(e) => setExtra({ ...extra, effectiveFrom: e.target.value })} />
                </Field>
                <Field label="Source of the new notification" hint="Blank = copy the current source; you can change it in the draft">
                  <input className="input" maxLength={500} value={extra.sourceRef} onChange={(e) => setExtra({ ...extra, sourceRef: e.target.value })} />
                </Field>
              </>
            )}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setPending(null)}>Cancel</button>
              <button type="button" className={pending.action === "discard" || pending.action === "retire" ? "btn-danger" : "btn-primary"} disabled={busy || ((pending.action === "retire" || pending.action === "reopen") && extra.reason.trim().length < 5)} onClick={confirm}>
                {busy ? "Working…" : CONFIRM[pending.action].verb}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function Actions({ rule, me, onEdit, onAsk }: { rule: Rule; me: { id: string; role: string; canPublish?: boolean }; onEdit: () => void; onAsk: (a: Action) => void }) {
  const author = rule.createdById === me.id;
  // Publishing and retiring need compliance.rules.publish (administrators by default).
  const admin = me.canPublish ?? me.role === "ADMIN";
  const buttons: { label: string; run: () => void; show: boolean; primary?: boolean }[] = [
    { label: "Edit", run: onEdit, show: rule.status === "DRAFT" && author },
    { label: "Mark reviewed", run: () => onAsk("review"), show: rule.status === "DRAFT" && !author, primary: true },
    { label: "Discard", run: () => onAsk("discard"), show: rule.status === "DRAFT" && (author || admin) },
    { label: "Publish", run: () => onAsk("publish"), show: rule.status === "REVIEWED" && admin && !author, primary: true },
    { label: "Send back to draft", run: () => onAsk("reopen"), show: rule.status === "REVIEWED" },
    { label: "Retire", run: () => onAsk("retire"), show: rule.status === "PUBLISHED" && admin },
    { label: "New version", run: () => onAsk("new-version"), show: rule.status === "PUBLISHED" || rule.status === "RETIRED" },
  ];
  const visible = buttons.filter((b) => b.show);
  const hint = rule.status === "DRAFT" && author ? "A colleague must review your draft." : rule.status === "REVIEWED" && (!admin || author) ? "An administrator other than the author publishes it." : null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {visible.map((b) => (
        <button key={b.label} type="button" className={b.primary ? "btn-primary" : "btn-secondary"} onClick={b.run}>
          {b.label === "New version" && <CopyPlus size={14} />} {b.label}
        </button>
      ))}
      {hint && <span className="text-xs text-slate-500">{hint}</span>}
    </div>
  );
}

function InForce({ group, today }: { group: Group; today: string }) {
  const live = group.rules.find((r) => r.status === "PUBLISHED" && day(r.effectiveFrom) <= today && (!r.effectiveTo || day(r.effectiveTo) >= today));
  return live ? <Badge tone="green">In force today: v{live.version}</Badge> : <Badge tone="amber">None in force today</Badge>;
}

/** Effective ranges on one time axis; open-ended rules run to the right edge. */
function Timeline({ rules, today }: { rules: Rule[]; today: string }) {
  const axis = useMemo(() => {
    const t = (s: string) => new Date(`${day(s)}T00:00:00Z`).getTime();
    const starts = rules.map((r) => t(r.effectiveFrom));
    const ends = rules.map((r) => (r.effectiveTo ? t(r.effectiveTo) : 0));
    const now = t(today);
    const min = Math.min(...starts, now);
    const max = Math.max(...ends, ...starts, now) + 180 * DAY;
    return { t, min, span: Math.max(DAY, max - min), now };
  }, [rules, today]);
  const pct = (ms: number) => `${(((ms - axis.min) / axis.span) * 100).toFixed(2)}%`;
  return (
    <div className="space-y-1.5" aria-label="Effective date timeline">
      {rules.map((r) => {
        const from = axis.t(r.effectiveFrom);
        const to = r.effectiveTo ? axis.t(r.effectiveTo) + DAY : axis.min + axis.span;
        return (
          <div key={r.id} className="flex items-center gap-2 text-xs">
            <span className="w-8 shrink-0 font-medium text-slate-600">v{r.version}</span>
            <div className="relative h-4 flex-1 rounded bg-slate-100">
              <div className={`absolute inset-y-0 rounded ${BAR[r.status]} ${r.status === "RETIRED" ? "opacity-60" : ""}`} style={{ left: pct(from), width: `max(4px, calc(${pct(to)} - ${pct(from)}))` }}
                title={`v${r.version} ${STATUS_LABEL[r.status]}: ${fmtDate(r.effectiveFrom)} → ${r.effectiveTo ? fmtDate(r.effectiveTo) : "no end date"}`} />
              <div className="absolute inset-y-[-2px] w-px bg-red-500" style={{ left: pct(axis.now) }} title="Today" />
            </div>
            <span className="w-20 shrink-0 text-right text-slate-500">{STATUS_LABEL[r.status]}</span>
          </div>
        );
      })}
      <div className="flex justify-between pl-10 pr-[5.5rem] text-[11px] text-slate-400">
        <span>{fmtDate(new Date(axis.min))}</span><span className="text-red-500">today</span><span>{fmtDate(new Date(axis.min + axis.span))}</span>
      </div>
    </div>
  );
}
