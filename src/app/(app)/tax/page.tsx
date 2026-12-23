"use client";

import { useCallback, useEffect, useState } from "react";
import { Calculator, FileCheck2, Paperclip, Plus, Trash2 } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtInstantDate, fmtMoney } from "@/lib/utils";

type Regime = "OLD" | "NEW";
type Status = "DRAFT" | "SUBMITTED" | "VERIFIED" | "REJECTED";
interface Item { section: string; label?: string | null; declared: number; verified?: number | null; documentId?: string | null }
interface PreviousEmployer { income: number; tds: number; employerName?: string | null; employerTan?: string | null }
interface Declaration {
  id: string; fy: string; regime: Regime; status: Status; items: Item[]; previousEmployer: PreviousEmployer | null;
  declaredTotal: number; verifiedTotal: number; submittedAt: string | null; verifiedAt: string | null; remarks: string | null;
}
interface TaxBreakdown { tax: number; rebate: number; surcharge: number; cess: number; total: number }
interface Projection {
  regime: Regime; available: boolean; message?: string; source?: string; projectedAnnualGross?: number; previousEmployerIncome?: number;
  standardDeduction?: number; deductions?: number; taxableIncome?: number; tax?: TaxBreakdown; tdsSoFar?: number; balance?: number;
}
interface MyData {
  fy: string; current: string; fyOptions: string[]; employee: { name: string; employeeCode: string };
  declaration: Declaration | null; editable: boolean; yearEnded: boolean;
  sections: { value: string; label: string }[];
  allowed: Record<Regime, Record<string, number | boolean> | null>;
  estimate: { note: string; paidMonths: number; projectedMonths: number; OLD: Projection; NEW: Projection };
  viewer: { canVerify: boolean };
}
interface ListRow { id: string; regime: Regime; status: Status; declaredTotal: number; verifiedTotal: number; submittedAt: string | null; items: number; employee: { id: string; employeeCode: string; name: string; pan: string | null } }
interface Detail { declaration: Declaration; employee: { employeeCode: string; name: string; pan: string | null }; documents: { id: string; category: string | null; mime: string | null }[] }

const STATUS_TONE: Record<Status, "slate" | "blue" | "green" | "red"> = { DRAFT: "slate", SUBMITTED: "blue", VERIFIED: "green", REJECTED: "red" };
const STATUS_LABEL: Record<Status, string> = { DRAFT: "Draft", SUBMITTED: "Submitted", VERIFIED: "Verified", REJECTED: "Sent back" };
const REGIME_LABEL: Record<Regime, string> = { NEW: "New regime (default)", OLD: "Old regime" };

async function uploadProof(file: File, category: string): Promise<string> {
  const form = new FormData();
  form.set("file", file);
  form.set("category", category.slice(0, 80));
  form.set("type", "OTHER");
  const res = await fetch("/api/documents", { method: "POST", body: form });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Upload failed");
  return data.id as string;
}

export default function TaxPage() {
  const [tab, setTab] = useState<"mine" | "verify">("mine");
  const [fy, setFy] = useState("");
  const [canVerify, setCanVerify] = useState(false);

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("view") === "verify") setTab("verify");
  }, []);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold text-slate-800"><Calculator size={18} /> Income tax declaration</h1>
          <p className="text-sm text-slate-500">Choose your tax regime and declare investments and exemptions for the financial year.</p>
        </div>
        {canVerify && (
          <div className="flex rounded-lg border border-slate-200 bg-white p-0.5 text-sm" role="tablist">
            {(["mine", "verify"] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
                className={`rounded-md px-3 py-1.5 ${tab === t ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50"}`}>
                {t === "mine" ? "My declaration" : "Verify declarations"}
              </button>
            ))}
          </div>
        )}
      </div>
      {tab === "mine" ? <MyDeclaration fy={fy} setFy={setFy} onViewer={setCanVerify} /> : <VerifyDeclarations fy={fy} setFy={setFy} />}
    </div>
  );
}

function FySelect({ value, options, onChange }: { value: string; options: string[]; onChange: (fy: string) => void }) {
  return (
    <select className="input w-auto" value={value} onChange={(e) => onChange(e.target.value)} aria-label="Financial year">
      {options.map((o) => <option key={o} value={o}>FY {o}</option>)}
    </select>
  );
}

function MyDeclaration({ fy, setFy, onViewer }: { fy: string; setFy: (fy: string) => void; onViewer: (v: boolean) => void }) {
  const [data, setData] = useState<MyData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [regime, setRegime] = useState<Regime>("NEW");
  const [items, setItems] = useState<Item[]>([]);
  const [prev, setPrev] = useState({ income: "", tds: "", employerName: "", employerTan: "" });
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const next = await api<MyData>(`/api/tax/declarations${fy ? `?fy=${fy}` : ""}`);
      setData(next);
      onViewer(next.viewer.canVerify);
      setRegime(next.declaration?.regime ?? "NEW");
      setItems(next.declaration?.items ?? []);
      const p = next.declaration?.previousEmployer;
      setPrev({ income: p ? String(p.income) : "", tds: p ? String(p.tds) : "", employerName: p?.employerName ?? "", employerTan: p?.employerTan ?? "" });
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [fy, onViewer]);
  useEffect(() => { void load(); }, [load]);

  if (error) return <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>;
  if (!data) return <Spinner />;
  const d = data.declaration;
  const editable = data.editable;
  const caps = data.allowed[regime];
  const sectionLabel = (s: string) => data.sections.find((x) => x.value === s)?.label ?? s;

  async function save(submit: boolean) {
    setBusy(true);
    try {
      const income = Number(prev.income || 0), tds = Number(prev.tds || 0);
      await api("/api/tax/declarations", {
        method: "PUT",
        body: JSON.stringify({
          fy: data!.fy, regime,
          items: items.map((i) => ({ section: i.section, label: i.label || null, declared: Number(i.declared) || 0, documentId: i.documentId || null })),
          previousEmployer: income > 0 || tds > 0 ? { income, tds, employerName: prev.employerName || null, employerTan: prev.employerTan || null } : null,
        }),
      });
      if (submit) await post("/api/tax/declarations", { action: "submit", fy: data!.fy });
      toast.success(submit ? "Declaration submitted to HR" : "Draft saved");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not save");
    } finally {
      setBusy(false);
    }
  }

  async function attach(index: number, file: File | undefined) {
    if (!file) return;
    try {
      const id = await uploadProof(file, `Tax proof ${items[index].section} FY ${data!.fy}`);
      setItems(items.map((it, i) => (i === index ? { ...it, documentId: id } : it)));
      toast.success("Proof uploaded; save the declaration to keep it");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Upload failed");
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <FySelect value={data.fy} options={data.fyOptions} onChange={setFy} />
        {d ? <Badge tone={STATUS_TONE[d.status]}>{STATUS_LABEL[d.status]}</Badge> : <Badge>Not started</Badge>}
        {d?.submittedAt && <span className="text-xs text-slate-500">Submitted {fmtInstantDate(d.submittedAt)}</span>}
        {d?.verifiedAt && d.status === "VERIFIED" && <span className="text-xs text-slate-500">Verified {fmtInstantDate(d.verifiedAt)}</span>}
      </div>
      {d?.remarks && <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-900">HR remarks: {d.remarks}</p>}
      {data.yearEnded && <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">FY {data.fy} has ended; this declaration is read-only.</p>}
      {!editable && !data.yearEnded && d && (
        <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">
          {d.status === "VERIFIED" ? "Your declaration and regime are verified and locked. Ask HR to reopen it if something changed." : "Your declaration is with HR for verification."}
        </p>
      )}

      <Card title="Tax regime" subtitle="If you do not choose, payroll deducts tax under the new regime.">
        <div className="flex flex-wrap gap-3">
          {(["NEW", "OLD"] as const).map((r) => (
            <label key={r} className={`flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-2 text-sm ${regime === r ? "border-brand-500 bg-brand-50" : "border-slate-200"}`}>
              <input type="radio" name="regime" value={r} checked={regime === r} disabled={!editable} onChange={() => setRegime(r)} /> {REGIME_LABEL[r]}
            </label>
          ))}
        </div>
        {!caps && <p className="mt-2 text-xs text-amber-700">{data.estimate[regime].message}</p>}
      </Card>

      <Card title="Investments, deductions and exemptions" subtitle="Declare what you expect for the whole year. HR verifies each amount against your proof.">
        {items.length === 0 && <EmptyState title="Nothing declared yet" hint="Add an item for each investment or exemption you want to claim." />}
        <div className="space-y-3">
          {items.map((item, i) => {
            const cap = caps?.[item.section];
            const allowed = cap === true || typeof cap === "number";
            return (
              <div key={i} className="grid gap-2 rounded-lg border border-slate-200 p-3 sm:grid-cols-[2fr_2fr_1fr_auto]">
                <Field label="Section">
                  <select className="input" value={item.section} disabled={!editable} onChange={(e) => setItems(items.map((it, j) => (j === i ? { ...it, section: e.target.value } : it)))}>
                    {data.sections.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
                  </select>
                </Field>
                <Field label="Description (optional)">
                  <input className="input" maxLength={120} value={item.label ?? ""} disabled={!editable} onChange={(e) => setItems(items.map((it, j) => (j === i ? { ...it, label: e.target.value } : it)))} />
                </Field>
                <Field label="Amount for the year (₹)">
                  <input className="input" type="number" min={0} step="any" value={String(item.declared ?? "")} disabled={!editable} onChange={(e) => setItems(items.map((it, j) => (j === i ? { ...it, declared: Number(e.target.value) } : it)))} />
                </Field>
                <div className="flex items-end gap-1 pb-0.5">
                  {item.documentId
                    ? <a className="btn-secondary" href={`/api/documents?id=${encodeURIComponent(item.documentId)}`}><FileCheck2 size={14} /> Proof</a>
                    : editable && (
                      <label className="btn-secondary cursor-pointer"><Paperclip size={14} /> Proof
                        <input type="file" accept="application/pdf,image/png,image/jpeg" className="hidden" onChange={(e) => attach(i, e.target.files?.[0])} />
                      </label>
                    )}
                  {editable && (
                    <button type="button" className="rounded p-2 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Remove item ${i + 1}`} onClick={() => setItems(items.filter((_, j) => j !== i))}>
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-slate-500 sm:col-span-4">
                  {!caps ? "No rule published for this regime yet." : !allowed ? `Not allowed under the ${regime === "OLD" ? "old" : "new"} regime: it will not reduce your tax.` : cap === true ? `${sectionLabel(item.section)}: no limit set.` : `Limit for the year: ${fmtMoney(cap as number)}.`}
                  {d?.status === "VERIFIED" && item.verified != null && <> · Verified: {fmtMoney(item.verified)}</>}
                </p>
              </div>
            );
          })}
        </div>
        {editable && (
          <button type="button" className="btn-secondary mt-3" onClick={() => setItems([...items, { section: data.sections[0]?.value ?? "80C", label: "", declared: 0 }])}>
            <Plus size={14} /> Add item
          </button>
        )}
      </Card>

      <Card title="Previous employer this year (optional)" subtitle="If you joined during the year, enter the salary and TDS from your earlier employer (Form 12B).">
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Salary paid (₹)"><input className="input" type="number" min={0} value={prev.income} disabled={!editable} onChange={(e) => setPrev({ ...prev, income: e.target.value })} /></Field>
          <Field label="TDS deducted (₹)"><input className="input" type="number" min={0} value={prev.tds} disabled={!editable} onChange={(e) => setPrev({ ...prev, tds: e.target.value })} /></Field>
          <Field label="Employer name"><input className="input" maxLength={200} value={prev.employerName} disabled={!editable} onChange={(e) => setPrev({ ...prev, employerName: e.target.value })} /></Field>
          <Field label="Employer TAN"><input className="input uppercase" maxLength={10} value={prev.employerTan} disabled={!editable} onChange={(e) => setPrev({ ...prev, employerTan: e.target.value.toUpperCase() })} /></Field>
        </div>
      </Card>

      {editable && (
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" disabled={busy} onClick={() => save(false)}>Save draft</button>
          <button type="button" className="btn-primary" disabled={busy} onClick={() => save(true)}>{busy ? "Working…" : "Submit to HR"}</button>
        </div>
      )}

      <Card title="Compare regimes" subtitle="Estimate only, not your actual TDS" action={<Badge tone="amber">Estimate</Badge>}>
        <p className="mb-3 text-xs text-slate-500">{data.estimate.note} Saved amounts are used: save your draft to refresh. Months paid so far: {data.estimate.paidMonths}; months projected: {data.estimate.projectedMonths}.</p>
        <div className="grid gap-3 md:grid-cols-2">
          {(["NEW", "OLD"] as const).map((r) => <ProjectionCard key={r} p={data.estimate[r]} chosen={regime === r} />)}
        </div>
      </Card>
    </div>
  );
}

function ProjectionCard({ p, chosen }: { p: Projection; chosen: boolean }) {
  const row = (label: string, value: number | undefined, strong = false) => (
    <div className={`flex justify-between gap-3 py-0.5 ${strong ? "font-semibold text-slate-800" : "text-slate-600"}`}><dt>{label}</dt><dd>{fmtMoney(value ?? 0)}</dd></div>
  );
  return (
    <div className={`rounded-lg border p-3 text-sm ${chosen ? "border-brand-400" : "border-slate-200"}`}>
      <p className="mb-2 flex items-center justify-between font-semibold text-slate-800">{REGIME_LABEL[p.regime]} {chosen && <Badge tone="brand">Your choice</Badge>}</p>
      {!p.available ? <p className="text-xs text-amber-700">{p.message}</p> : (
        <>
          <dl>
            {row("Projected salary for the year", p.projectedAnnualGross)}
            {!!p.previousEmployerIncome && row("Previous employer salary", p.previousEmployerIncome)}
            {row("Standard deduction", p.standardDeduction)}
            {row("Deductions and exemptions allowed", p.deductions)}
            {row("Taxable income", p.taxableIncome, true)}
            {row("Tax on income", p.tax?.tax)}
            {!!p.tax?.rebate && row("Rebate u/s 87A", p.tax.rebate)}
            {!!p.tax?.surcharge && row("Surcharge", p.tax.surcharge)}
            {row("Cess", p.tax?.cess)}
            {row("Estimated tax for the year", p.tax?.total, true)}
            {row("TDS already deducted", p.tdsSoFar)}
            {row("Still to be deducted", Math.max(0, p.balance ?? 0), true)}
          </dl>
          <p className="mt-2 text-[11px] text-slate-400">Rates: {p.source}</p>
        </>
      )}
    </div>
  );
}

function VerifyDeclarations({ fy, setFy }: { fy: string; setFy: (fy: string) => void }) {
  const [status, setStatus] = useState("SUBMITTED");
  const [data, setData] = useState<{ fy: string; current: string; declarations: ListRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    const q = new URLSearchParams({ view: "all" });
    if (fy) q.set("fy", fy);
    if (status) q.set("status", status);
    try {
      setData(await api(`/api/tax/declarations?${q}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [fy, status]);
  useEffect(() => { void load(); }, [load]);

  const current = data?.current ?? fy;
  const shift = (f: string, n: number) => { const s = Number(f.slice(0, 4)) + n; return `${s}-${String((s + 1) % 100).padStart(2, "0")}`; };
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {current && <FySelect value={data?.fy ?? current} options={[shift(current, -1), current, shift(current, 1)]} onChange={setFy} />}
        <select className="input w-auto" value={status} onChange={(e) => setStatus(e.target.value)} aria-label="Status">
          <option value="">All statuses</option>
          {(Object.keys(STATUS_LABEL) as Status[]).map((s) => <option key={s} value={s}>{STATUS_LABEL[s]}</option>)}
        </select>
      </div>
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {!data && !error && <Spinner />}
      {data && (
        <Card>
          {data.declarations.length === 0 ? <EmptyState title="No declarations" hint="Declarations of employees in your plants appear here once they are saved." /> : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead><tr className="text-left text-xs text-slate-500"><th className="py-2">Employee</th><th>PAN</th><th>Regime</th><th>Status</th><th className="text-right">Declared</th><th className="text-right">Verified</th><th /></tr></thead>
                <tbody className="divide-y divide-slate-100">
                  {data.declarations.map((r) => (
                    <tr key={r.id}>
                      <td className="py-2"><span className="font-medium text-slate-800">{r.employee.name}</span> <span className="text-xs text-slate-500">{r.employee.employeeCode}</span></td>
                      <td className="font-mono text-xs">{r.employee.pan ?? "—"}</td>
                      <td>{r.regime === "OLD" ? "Old" : "New"}</td>
                      <td><Badge tone={STATUS_TONE[r.status]}>{STATUS_LABEL[r.status]}</Badge></td>
                      <td className="text-right">{fmtMoney(r.declaredTotal)}</td>
                      <td className="text-right">{r.status === "VERIFIED" ? fmtMoney(r.verifiedTotal) : "—"}</td>
                      <td className="text-right"><button type="button" className="btn-secondary" onClick={() => setOpenId(r.id)}>Open</button></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
      {openId && <VerifyModal id={openId} onClose={() => setOpenId(null)} onDone={() => { setOpenId(null); void load(); }} />}
    </div>
  );
}

function VerifyModal({ id, onClose, onDone }: { id: string; onClose: () => void; onDone: () => void }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [amounts, setAmounts] = useState<string[]>([]);
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Detail>(`/api/tax/declarations?id=${encodeURIComponent(id)}`)
      .then((d) => { setDetail(d); setAmounts(d.declaration.items.map((i) => String(i.verified ?? i.declared))); })
      .catch((e) => setError(e instanceof Error ? e.message : "Failed to load"));
  }, [id]);

  async function run(body: Record<string, unknown>, done: string) {
    setBusy(true);
    try {
      await post("/api/tax/declarations", { id, ...body });
      toast.success(done);
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  const d = detail?.declaration;
  return (
    <Modal open onClose={() => !busy && onClose()} title={detail ? `Declaration: ${detail.employee.name} (${detail.employee.employeeCode})` : "Declaration"} wide>
      {!detail && !error && <Spinner />}
      {error && <p className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {d && (
        <div className="space-y-3 text-sm">
          <p className="text-slate-600">FY {d.fy} · {REGIME_LABEL[d.regime]} · <Badge tone={STATUS_TONE[d.status]}>{STATUS_LABEL[d.status]}</Badge> · PAN {detail.employee.pan ?? "not recorded"}</p>
          {d.items.length === 0 && <p className="text-slate-500">No items declared.</p>}
          {d.items.map((item, i) => (
            <div key={i} className="grid items-end gap-2 rounded-lg border border-slate-200 p-2 sm:grid-cols-[2fr_1fr_1fr_auto]">
              <div><p className="font-medium text-slate-800">{item.section}</p>{item.label && <p className="text-xs text-slate-500">{item.label}</p>}</div>
              <p>Declared {fmtMoney(item.declared)}</p>
              <Field label="Verified (₹)">
                <input className="input" type="number" min={0} max={item.declared} step="any" disabled={d.status !== "SUBMITTED"} value={amounts[i] ?? ""} onChange={(e) => setAmounts(amounts.map((a, j) => (j === i ? e.target.value : a)))} />
              </Field>
              {item.documentId ? <a className="btn-secondary" href={`/api/documents?id=${encodeURIComponent(item.documentId)}`}><FileCheck2 size={14} /> Proof</a> : <span className="text-xs text-slate-400">No proof</span>}
            </div>
          ))}
          {d.previousEmployer && <p className="text-slate-600">Previous employer: salary {fmtMoney(d.previousEmployer.income)}, TDS {fmtMoney(d.previousEmployer.tds)}{d.previousEmployer.employerName ? ` (${d.previousEmployer.employerName})` : ""}</p>}
          <Field label={d.status === "SUBMITTED" ? "Remarks (required to send back)" : "Reason (required to reopen)"}>
            <input className="input" maxLength={500} value={remarks} onChange={(e) => setRemarks(e.target.value)} />
          </Field>
          <div className="flex flex-wrap justify-end gap-2">
            {d.status === "SUBMITTED" && (
              <>
                <button type="button" className="btn-danger" disabled={busy} onClick={() => run({ action: "reject", remarks }, "Sent back to the employee")}>Send back</button>
                <button type="button" className="btn-primary" disabled={busy} onClick={() => run({ action: "verify", items: amounts.map((a) => ({ verified: Number(a) || 0 })), remarks: remarks || null }, "Declaration verified")}>Verify</button>
              </>
            )}
            {(d.status === "VERIFIED" || d.status === "SUBMITTED") && (
              <button type="button" className="btn-secondary" disabled={busy} onClick={() => run({ action: "reopen", reason: remarks }, "Reopened for the employee")}>Reopen for changes</button>
            )}
          </div>
          <p className="text-[11px] text-slate-400">Reopening unlocks the regime and items; the change is recorded in the audit log.</p>
        </div>
      )}
    </Modal>
  );
}
