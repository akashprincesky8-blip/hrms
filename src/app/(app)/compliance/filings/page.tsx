"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AlertTriangle, Download, FileSpreadsheet, RefreshCw } from "lucide-react";
import { api, patch } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate, fmtInstantDate, todayISO } from "@/lib/utils";
import { STATE_SUGGESTIONS } from "@/lib/statutory-rules";

type Kind = "PF_ECR" | "ESI_RETURN" | "PT_RETURN" | "LWF_RETURN" | "TDS_24Q";
type Status = "GENERATED" | "FILED" | "PAID" | "SUPERSEDED";
interface Problem { employeeCode?: string; name?: string; message: string; blocking: boolean }
interface Filing {
  /** `state` is the stored scope key; `stateCode` and `establishment` are its parts. */
  id: string; kind: Kind; period: string; state: string | null; stateCode: string | null; establishment: string | null; fileName: string; fileSha256: string; rowCount: number;
  totalsJson: Record<string, unknown> & { rateSource?: { label: string }; rounding?: string; warnings?: Problem[]; assumptions?: string[] };
  status: Status; challanRef: string | null; challanDate: string | null; amountPaid: string | null; notes: string | null;
  generatedById: string; generatedAt: string; filedById: string | null; filedAt: string | null;
}
interface Establishment { key: string; code: string; state: string | null; plants: string[]; employees: number }
interface Unassigned { state: string | null; plants: string[]; employees: number }
type GeneratedKind = "PF_ECR" | "ESI_RETURN" | "PT_RETURN" | "LWF_RETURN";
interface ListResponse {
  filings: Filing[]; people: Record<string, string>; states: string[]; runs: { month: string; status: string; approvedAt: string | null }[]; allPlants: boolean;
  establishments?: Record<GeneratedKind, { label: string; establishments: Establishment[]; unassigned: Unassigned[] }>;
}

const KIND_LABEL: Record<Kind, string> = { PF_ECR: "PF ECR", ESI_RETURN: "ESI contribution", PT_RETURN: "Professional tax", LWF_RETURN: "Labour welfare fund", TDS_24Q: "TDS 24Q" };
const GENERATED: Kind[] = ["PF_ECR", "ESI_RETURN", "PT_RETURN", "LWF_RETURN"];
const STATE_KINDS = new Set<Kind>(["PT_RETURN", "LWF_RETURN"]);
const STATUS_TONE = { GENERATED: "blue", FILED: "amber", PAID: "green", SUPERSEDED: "slate" } as const;
const STATUS_LABEL = { GENERATED: "Generated", FILED: "Uploaded", PAID: "Paid", SUPERSEDED: "Superseded" } as const;

/** What HR uploads where, and what we are not sure of. Mirrors docs/STATUTORY_FILES.md. */
const HELP: Record<string, { upload: string; caution: string }> = {
  PF_ECR: {
    upload: "EPFO Unified Portal (employer login) → Payments → ECR upload. Text file, one line per member, 11 fields separated by #~#, whole rupees.",
    caution: "Members without a 12-digit UAN block the file. NCP days are whole calendar days derived from payroll LOP. A member turning 58 this month is flagged: check EPS for that line. Arrears and refund of advances are not filled (0).",
  },
  ESI_RETURN: {
    upload: "ESIC employer portal → Monthly contributions → upload. Copy the rows into ESIC's own Excel template and save it in the format the portal asks for; this CSV has the same columns.",
    caution: "Reason codes are filled only for exits (2 left service, 3 retired, 5 expired, with last working day) and 0 for other rows with paid days. Zero-day rows without a known reason are left blank and flagged: fill them in before upload. Check the column headings against the template currently on the portal.",
  },
  PT_RETURN: {
    upload: "State professional-tax portal for the chosen state. The CSV has a slab-wise summary followed by employee rows; copy the figures into the state's return form.",
    caution: "Uses the published PT rule for the state, else the company payroll slabs (shown as the source). State return forms differ; this is the data, not the state's own form.",
  },
  LWF_RETURN: {
    upload: "State labour welfare board portal or form for the chosen state.",
    caution: "Generated only when a published LWF rule exists for the state and the month is one of its deduction months.",
  },
};

const stateName = (code: string | null) => (code ? `${STATE_SUGGESTIONS.find((s) => s.code === code)?.name ?? code} (${code})` : "All plants");
const SHORT_CODE: Record<GeneratedKind, string> = { PF_ECR: "PF code", ESI_RETURN: "ESI code", PT_RETURN: "PT reg.", LWF_RETURN: "LWF reg." };
/** Where a return applies: state and/or establishment code. */
function scopeLabel(f: Pick<Filing, "kind" | "stateCode" | "establishment">): string {
  const parts = [f.stateCode ? stateName(f.stateCode) : null, f.establishment ? `${SHORT_CODE[f.kind as GeneratedKind] ?? "Code"} ${f.establishment}` : null].filter(Boolean);
  return parts.join(" · ");
}
const plantList = (plants: string[]) => (plants.length > 3 ? `${plants.slice(0, 3).join(", ")} +${plants.length - 3}` : plants.join(", "));
const inr = (v: unknown) => (typeof v === "number" ? `₹${v.toLocaleString("en-IN", { maximumFractionDigits: 2 })}` : "—");

function headline(f: Filing): string {
  const t = f.totalsJson;
  switch (f.kind) {
    case "PF_ECR": return `${t.members} members · EE ${inr(t.epfContribution)} · ER ${inr(t.employerContribution)} (EPS ${inr(t.epsContribution)})`;
    case "ESI_RETURN": return `${t.employees} employees · wages ${inr(t.wages)} · EE ${inr(t.employeeContribution)}`;
    case "PT_RETURN": return `${t.employees} employees · PT ${inr(t.taxDeducted)}`;
    case "LWF_RETURN": return `${t.employees} employees · EE ${inr(t.employeeContribution)} · ER ${inr(t.employerContribution)}`;
    default: return `${f.rowCount} rows`;
  }
}

/** Last month whose payroll is approved, else the previous calendar month. */
function defaultMonth(runs: ListResponse["runs"]): string {
  const locked = runs.find((r) => r.status === "LOCKED");
  if (locked) return locked.month;
  const d = new Date(`${todayISO().slice(0, 7)}-01T00:00:00Z`);
  d.setUTCMonth(d.getUTCMonth() - 1);
  return d.toISOString().slice(0, 7);
}

export default function StatutoryFilingsPage() {
  const [data, setData] = useState<ListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filters, setFilters] = useState({ kind: "", period: "", showSuperseded: false });
  const [form, setForm] = useState({ kind: "PF_ECR" as Kind, month: "", state: "", establishment: "" });
  const [problems, setProblems] = useState<{ title: string; list: Problem[] } | null>(null);
  const [needsSupersede, setNeedsSupersede] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [challan, setChallan] = useState<{ filing: Filing; ref: string; date: string; amount: string; notes: string } | null>(null);

  const load = useCallback(async () => {
    const q = new URLSearchParams(Object.entries({ kind: filters.kind, period: filters.period }).filter(([, v]) => v));
    try {
      const res = await api<ListResponse>(`/api/compliance/filings?${q}`);
      setData(res);
      setError(null);
      setForm((f) => (f.month ? f : { ...f, month: defaultMonth(res.runs), state: f.state || res.states[0] || "" }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load returns");
    }
  }, [filters.kind, filters.period]);
  useEffect(() => { void load(); }, [load]);

  const run = data?.runs.find((r) => r.month === form.month);
  const visible = useMemo(() => (data?.filings ?? []).filter((f) => filters.showSuperseded || f.status !== "SUPERSEDED"), [data, filters.showSuperseded]);
  const who = (id: string | null) => (id ? data?.people[id] ?? "another user" : "—");

  async function generate(supersedeFiled = false) {
    setBusy(true); setProblems(null);
    try {
      const body = {
        kind: form.kind, month: form.month, ...(STATE_KINDS.has(form.kind) ? { state: form.state } : {}),
        ...(form.establishment ? { establishment: form.establishment } : {}), ...(supersedeFiled ? { supersedeFiled: true, reason } : {}),
      };
      const res = await fetch("/api/compliance/filings", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const out = await res.json().catch(() => ({ error: "Request failed" })) as { error?: string; errors?: Problem[]; filing?: Filing };
      if (res.status === 409 && /already (filed|paid)/.test(out.error ?? "")) { setNeedsSupersede(out.error!); return; }
      if (!res.ok) {
        if (out.errors?.length) setProblems({ title: out.error ?? "Fix these problems and generate again", list: out.errors });
        else toast.error(out.error ?? "Could not generate the return");
        return;
      }
      setNeedsSupersede(null); setReason("");
      toast.success(`${KIND_LABEL[form.kind]} for ${form.month}${form.establishment ? ` (${form.establishment})` : ""} generated (${out.filing?.rowCount ?? 0} rows)`);
      if (out.errors?.length) setProblems({ title: "Generated. Read these warnings before you upload the file", list: out.errors });
      await load();
    } finally { setBusy(false); }
  }

  async function markFiled(f: Filing) {
    try {
      await patch(`/api/compliance/filings/${f.id}`, { action: "file" });
      toast.success("Marked as uploaded on the portal");
      await load();
    } catch (e) { toast.error(e instanceof Error ? e.message : "Action failed"); }
  }

  async function saveChallan() {
    if (!challan) return;
    const amount = Number(challan.amount);
    if (!challan.ref.trim() || !challan.date || !Number.isFinite(amount) || amount <= 0) { toast.error("Enter the challan reference, date and amount paid"); return; }
    setBusy(true);
    try {
      await patch(`/api/compliance/filings/${challan.filing.id}`, { action: "challan", challanRef: challan.ref, challanDate: challan.date, amountPaid: Math.round(amount * 100) / 100, ...(challan.notes.trim() ? { notes: challan.notes } : {}) });
      toast.success("Challan recorded");
      setChallan(null);
      await load();
    } catch (e) { toast.error(e instanceof Error ? e.message : "Could not record the challan"); } finally { setBusy(false); }
  }

  const help = HELP[form.kind];
  // Establishments of the chosen return (PT/LWF: within the chosen state).
  const stateKind = STATE_KINDS.has(form.kind);
  const estInfo = data?.establishments?.[form.kind as GeneratedKind];
  const estOptions = (estInfo?.establishments ?? []).filter((e) => !stateKind || e.state === form.state);
  const unassigned = (estInfo?.unassigned ?? []).filter((u) => !stateKind || u.state === form.state);
  const unassignedCount = unassigned.reduce((n, u) => n + u.employees, 0);
  const wholeAllowed = stateKind || data?.allPlants !== false;
  const pick = (patch: Partial<typeof form>) => { setForm({ ...form, ...patch }); setNeedsSupersede(null); setProblems(null); };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><FileSpreadsheet size={20} /> Statutory returns</h1>
          <p className="text-sm text-slate-500">PF ECR, ESI, professional tax and LWF files from approved payroll, with filing and challan status</p>
        </div>
        <button className="btn-secondary" onClick={() => void load()}><RefreshCw size={15} /> Refresh</button>
      </div>

      <div role="note" className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
        <span>Files are prepared here and uploaded by you on the EPFO, ESIC or state portal; nothing is sent to any portal. Rates come from published statutory rules, else the company payroll rules (each return shows which). Portal layouts change: compare the file with the portal&apos;s current template before uploading.</span>
      </div>

      <Card title="Generate a return" subtitle="Only from a payroll run that has been approved">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Return">
            <select className="input w-56" value={form.kind} onChange={(e) => pick({ kind: e.target.value as Kind, establishment: "" })}>
              {GENERATED.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
            </select>
          </Field>
          <Field label="Payroll month">
            <input type="month" className="input w-44" value={form.month} onChange={(e) => { setForm({ ...form, month: e.target.value }); setNeedsSupersede(null); }} />
          </Field>
          {stateKind && (
            <Field label="State">
              <select className="input w-56" value={form.state} onChange={(e) => pick({ state: e.target.value, establishment: "" })}>
                {!data?.states.length && <option value="">No plant has a state</option>}
                {data?.states.map((s) => <option key={s} value={s}>{stateName(s)}</option>)}
              </select>
            </Field>
          )}
          {estOptions.length > 0 || unassignedCount > 0 ? (
            <Field label="Establishment" hint={estInfo ? `By the plant's ${estInfo.label}` : undefined}>
              <select className="input w-72" value={form.establishment} onChange={(e) => pick({ establishment: e.target.value })}>
                <option value="" disabled={!wholeAllowed}>{stateKind ? "Whole state" : "Whole company"}{wholeAllowed ? "" : " (needs every plant)"}</option>
                {estOptions.map((e) => <option key={e.key} value={e.code}>{e.code}: {plantList(e.plants)} ({e.employees})</option>)}
                {unassignedCount > 0 && <option value="__unassigned" disabled>No code: {plantList(unassigned.flatMap((u) => u.plants))} ({unassignedCount}), cannot be filed</option>}
              </select>
            </Field>
          ) : !stateKind && (
            <Field label="Scope"><input className="input w-44" disabled value="Whole company" /></Field>
          )}
          <button className="btn-primary" disabled={busy || !form.month || (stateKind && !form.state) || (!form.establishment && !wholeAllowed)} onClick={() => void generate()}>
            {busy ? "Generating…" : "Generate"}
          </button>
        </div>
        <p className="mt-2 text-xs">
          {!form.month ? null : !run ? <span className="text-slate-500">No payroll run for {form.month}.</span>
            : run.status === "LOCKED" ? <span className="text-emerald-700">Payroll for {form.month} is approved.</span>
            : <span className="text-amber-700">Payroll for {form.month} is {run.status === "COMPLETED" ? "calculated but not approved" : run.status.toLowerCase()}: approve it before generating returns.</span>}
          {!wholeAllowed && !form.establishment && <span className="ml-2 text-amber-700">Company-wide returns need access to every plant; choose an establishment whose plants are all yours.</span>}
        </p>
        {!form.establishment && estOptions.length > 1 && (
          <p className="mt-1 text-xs text-amber-700">Plants carry {estOptions.length} different {estInfo?.label}s. The portal takes one return per establishment: choose each establishment in turn.</p>
        )}
        {unassignedCount > 0 && (estOptions.length > 0 || !!form.establishment) && (
          <p className="mt-1 text-xs text-amber-700">{unassignedCount} current employee(s) are at plants without a {estInfo?.label} ({plantList(unassigned.flatMap((u) => u.plants))}) and fall in no establishment&apos;s return. Set the code on the plant, or use the {stateKind ? "whole-state" : "whole-company"} return.</p>
        )}
        {help && (
          <div className="mt-3 space-y-1 rounded-lg bg-slate-50 px-3 py-2 text-xs text-slate-600">
            <p><span className="font-medium text-slate-700">Where it goes: </span>{help.upload}</p>
            <p><span className="font-medium text-slate-700">Check before upload: </span>{help.caution}</p>
          </div>
        )}
        {needsSupersede && (
          <div className="mt-3 space-y-2 rounded-lg border border-red-200 bg-red-50 p-3 text-sm text-red-800">
            <p>{needsSupersede}</p>
            <Field label="Why are you replacing a return that was already filed? *" hint="At least 10 characters; recorded in the audit log. File the revised return on the portal as a correction.">
              <input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
            </Field>
            <div className="flex gap-2">
              <button className="btn-danger" disabled={busy || reason.trim().length < 10} onClick={() => void generate(true)}>Replace filed return</button>
              <button className="btn-secondary" disabled={busy} onClick={() => setNeedsSupersede(null)}>Cancel</button>
            </div>
          </div>
        )}
        {problems && <ProblemList title={problems.title} list={problems.list} />}
      </Card>

      <div className="flex flex-wrap items-end gap-3">
        <Field label="Return">
          <select className="input w-56" value={filters.kind} onChange={(e) => setFilters({ ...filters, kind: e.target.value })}>
            <option value="">All returns</option>
            {GENERATED.map((k) => <option key={k} value={k}>{KIND_LABEL[k]}</option>)}
          </select>
        </Field>
        <Field label="Period">
          <input type="month" className="input w-44" value={filters.period} onChange={(e) => setFilters({ ...filters, period: e.target.value })} />
        </Field>
        <label className="flex items-center gap-2 pb-2 text-sm text-slate-600">
          <input type="checkbox" checked={filters.showSuperseded} onChange={(e) => setFilters({ ...filters, showSuperseded: e.target.checked })} /> Show superseded
        </label>
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {!data && !error && <Spinner />}
      {data && visible.length === 0 && <Card><EmptyState title="No returns yet" hint="Approve a payroll run, then generate its PF, ESI, PT or LWF file above." /></Card>}

      {visible.length > 0 && (
        <Card>
          <ul className="divide-y divide-slate-100">
            {visible.map((f) => (
              <li key={f.id} className="py-3">
                <div className="flex flex-wrap items-center gap-2 text-sm">
                  <span className="font-semibold text-slate-800">{KIND_LABEL[f.kind]}</span>
                  <span className="text-slate-600">{f.period}</span>
                  {scopeLabel(f) && <span className="text-slate-500">{scopeLabel(f)}</span>}
                  <Badge tone={STATUS_TONE[f.status]}>{STATUS_LABEL[f.status]}</Badge>
                  {!!f.totalsJson.warnings?.length && <Badge tone="amber">{f.totalsJson.warnings.length} warning{f.totalsJson.warnings.length === 1 ? "" : "s"}</Badge>}
                  <span className="text-slate-600">{headline(f)}</span>
                  <span className="ml-auto flex flex-wrap gap-2">
                    <a className="btn-secondary" href={`/api/compliance/filings/${f.id}`} download={f.fileName}><Download size={14} /> {f.fileName}</a>
                    {f.status === "GENERATED" && <button className="btn-secondary" onClick={() => void markFiled(f)}>Mark uploaded</button>}
                    {(f.status === "GENERATED" || f.status === "FILED") && (
                      <button className="btn-primary" onClick={() => setChallan({ filing: f, ref: "", date: todayISO(), amount: "", notes: "" })}>Record challan</button>
                    )}
                  </span>
                </div>
                <details className="mt-2">
                  <summary className="cursor-pointer text-xs text-slate-500">
                    Generated by {who(f.generatedById)} on {fmtInstantDate(f.generatedAt)}
                    {f.filedAt && <> · uploaded {fmtInstantDate(f.filedAt)} by {who(f.filedById)}</>}
                    {f.challanRef && <> · challan {f.challanRef} of {fmtDate(f.challanDate)} for {inr(Number(f.amountPaid))}</>}
                  </summary>
                  <div className="mt-2 space-y-2 rounded-lg bg-slate-50/70 p-3 text-xs text-slate-600">
                    <p><span className="font-medium">Rates: </span>{f.totalsJson.rateSource?.label ?? "—"}</p>
                    {f.totalsJson.rounding && <p><span className="font-medium">Rounding: </span>{f.totalsJson.rounding}</p>}
                    {f.totalsJson.assumptions?.map((a) => <p key={a} className="text-amber-800">{a}</p>)}
                    <p className="break-all"><span className="font-medium">SHA-256: </span>{f.fileSha256}</p>
                    {f.notes && <p className="whitespace-pre-wrap">{f.notes}</p>}
                    {!!f.totalsJson.warnings?.length && <ProblemList title="Warnings when generated" list={f.totalsJson.warnings} />}
                  </div>
                </details>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Modal open={!!challan} onClose={() => !busy && setChallan(null)} title={challan ? `Record challan: ${KIND_LABEL[challan.filing.kind]} ${challan.filing.period}${scopeLabel(challan.filing) ? ` ${scopeLabel(challan.filing)}` : ""}` : ""}>
        {challan && (
          <div className="space-y-3">
            <p className="text-sm text-slate-600">Enter the payment as shown on the portal&apos;s challan / receipt. The return is then marked paid.</p>
            <p className="text-xs text-slate-500">This return: {headline(challan.filing)}. The challan amount is computed by the portal (it may include charges not in this file).</p>
            <Field label="Challan reference *" hint="TRRN / CRN for EPFO, challan number for ESIC, receipt number for state portals">
              <input className="input" maxLength={100} value={challan.ref} onChange={(e) => setChallan({ ...challan, ref: e.target.value })} />
            </Field>
            <Field label="Challan date *"><input type="date" className="input" max={todayISO()} value={challan.date} onChange={(e) => setChallan({ ...challan, date: e.target.value })} /></Field>
            <Field label="Amount paid (₹) *"><input type="number" min="0.01" step="0.01" className="input" value={challan.amount} onChange={(e) => setChallan({ ...challan, amount: e.target.value })} /></Field>
            <Field label="Notes"><input className="input" maxLength={1000} value={challan.notes} onChange={(e) => setChallan({ ...challan, notes: e.target.value })} /></Field>
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => setChallan(null)}>Cancel</button>
              <button type="button" className="btn-primary" disabled={busy} onClick={() => void saveChallan()}>{busy ? "Saving…" : "Record challan"}</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function ProblemList({ title, list }: { title: string; list: Problem[] }) {
  const blocking = list.filter((p) => p.blocking);
  const warnings = list.filter((p) => !p.blocking);
  return (
    <div className="mt-3 space-y-2">
      <p className="text-sm font-medium text-slate-700">{title}</p>
      {[{ items: blocking, cls: "border-red-200 bg-red-50 text-red-800", label: "Must fix" }, { items: warnings, cls: "border-amber-200 bg-amber-50 text-amber-900", label: "Check" }]
        .filter((g) => g.items.length)
        .map((g) => (
          <ul key={g.label} className={`space-y-1 rounded-lg border px-3 py-2 text-xs ${g.cls}`}>
            {g.items.map((p, i) => (
              <li key={i}><span className="font-semibold">{g.label}{p.employeeCode ? ` · ${p.employeeCode} ${p.name ?? ""}` : ""}: </span>{p.message}</li>
            ))}
          </ul>
        ))}
    </div>
  );
}
