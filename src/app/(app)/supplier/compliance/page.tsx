"use client";

/**
 * Labour-provider portal: compliance (role CONTRACTOR). The provider's own
 * licences, its PF/ESI challans and the months it still owes; it submits a
 * challan here and HR verifies it. The provider comes from the session only.
 */
import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, FileUp } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtMoney } from "@/lib/utils";
import { PROOF_ACCEPT, ProofCell, uploadProof } from "../../contractors/_parts/proof";

interface Licence { id: string; kindLabel: string; number: string; plant: string | null; validTo: string | null; maxWorkers: number | null; status: string; daysLeft: number | null; verified: boolean; documentId: string | null }
interface Challan { id: string; kind: string; month: string; amount: number; workerCount: number; rosterSize: number | null; challanRef: string; paidOn: string; status: string; remarks: string | null; dueOn: string; late: boolean; documentId: string | null }
interface Payload {
  today: string; month: string; dueDay: number; kinds: string[];
  contractor: { id: string; name: string; isActive: boolean } | null;
  licences: Licence[];
  headcount: { month: string; total: number; byPlant: { plant: string; count: number }[] } | null;
  warnings: { type: string; message: string }[];
  challanGaps: { month: string; kind: string; state: string }[];
  challans: Challan[];
}

const STATUS_TONE: Record<string, "green" | "amber" | "red" | "slate"> = { SUBMITTED: "amber", VERIFIED: "green", REJECTED: "red", VALID: "green", EXPIRING: "amber", EXPIRED: "red", NO_EXPIRY: "slate" };
const lastMonth = (month: string) => {
  const [y, m] = month.split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 7);
};

export default function SupplierCompliance() {
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ kind: "PF", month: "", amount: "", workerCount: "", challanRef: "", paidOn: "" });
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [proof, setProof] = useState<File | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Payload>("/api/contractors/compliance/mine"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load your compliance");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  function start(kind = "PF", month?: string) {
    if (!data) return;
    setForm({ kind, month: month ?? lastMonth(data.month), amount: "", workerCount: "", challanRef: "", paidOn: data.today });
    setProof(null);
    setActionError(null);
    setOpen(true);
  }

  async function submit() {
    setBusy(true);
    setActionError(null);
    try {
      const saved = await post<{ challan: { id: string } }>("/api/contractors/compliance/challans", {
        kind: form.kind, month: form.month, amount: Number(form.amount), workerCount: Number(form.workerCount), challanRef: form.challanRef.trim(), paidOn: form.paidOn,
      });
      if (proof) {
        try {
          await uploadProof(proof, { challanId: saved.challan.id });
        } catch (e) {
          // The challan is saved; only the file failed. Say so and keep going.
          toast.error(`Challan saved, but the proof did not upload: ${e instanceof Error ? e.message : "Upload failed"}. Upload it from the table.`);
        }
      }
      toast.success("Challan submitted for verification");
      setOpen(false);
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not submit");
    }
    setBusy(false);
  }

  const valid = !!form.month && Number(form.amount) > 0 && Number.isInteger(Number(form.workerCount)) && form.workerCount !== "" && form.challanRef.trim().length >= 3 && !!form.paidOn;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <Link href="/supplier" className="inline-flex items-center gap-1 text-xs font-medium text-brand-700 hover:underline"><ArrowLeft size={12} /> Workers & invoices</Link>
          <h1 className="text-xl font-bold text-slate-800">Compliance{data?.contractor ? ` · ${data.contractor.name}` : ""}</h1>
          <p className="text-sm text-slate-500">Submit your monthly PF and ESI challans (due by the {data?.dueDay ?? 15}th of the next month). The company verifies them.</p>
        </div>
        {data?.contractor?.isActive && <button className="btn-primary" onClick={() => start()}><FileUp size={15} /> Submit challan</button>}
      </div>
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {!data && !error && <Spinner />}
      {data && (
        <>
          {data.warnings.length > 0 && (
            <Card title="Needs your attention">
              <ul className="space-y-1 text-sm">
                {data.warnings.map((w, i) => <li key={i} className="flex items-start gap-2 text-amber-800"><AlertTriangle size={14} className="mt-0.5 shrink-0" /> {w.message}</li>)}
              </ul>
              {data.challanGaps.length > 0 && (
                <div className="mt-3 flex flex-wrap gap-2">
                  {data.challanGaps.map((g) => <button key={`${g.kind}-${g.month}`} className="btn-secondary" onClick={() => start(g.kind, g.month)}>Submit {g.kind} {g.month}</button>)}
                </div>
              )}
            </Card>
          )}

          <Card title="Your challans">
            {data.challans.length === 0 ? <EmptyState title="No challans submitted yet" /> : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-slate-500"><tr><th className="py-2 pr-3">Challan</th><th className="py-2 pr-3">Amount</th><th className="py-2 pr-3">Workers</th><th className="py-2 pr-3">Paid</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Proof</th><th /></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.challans.map((c) => (
                      <tr key={c.id}>
                        <td className="py-2 pr-3">{c.kind} · {c.month}<p className="text-xs text-slate-400">{c.challanRef}</p></td>
                        <td className="py-2 pr-3">{fmtMoney(c.amount)}</td>
                        <td className="py-2 pr-3 text-xs">{c.workerCount}{c.rosterSize != null && c.rosterSize !== c.workerCount && <p className="text-amber-700">Roster: {c.rosterSize}</p>}</td>
                        <td className="py-2 pr-3 text-xs">{c.paidOn}{c.late && <p className="text-amber-700">After due date {c.dueOn}</p>}</td>
                        <td className="py-2 pr-3"><Badge tone={STATUS_TONE[c.status] ?? "slate"}>{c.status === "SUBMITTED" ? "Awaiting verification" : c.status === "VERIFIED" ? "Verified" : "Rejected"}</Badge>
                          {c.remarks && <p className="mt-0.5 max-w-xs text-xs text-slate-500">{c.remarks}</p>}</td>
                        <td className="py-2 pr-3"><ProofCell documentId={c.documentId} target={{ challanId: c.id }} canUpload={c.status !== "VERIFIED" && !!data.contractor?.isActive} label={`${c.kind} challan ${c.month}`} onUploaded={load} /></td>
                        <td className="py-2 text-right">{c.status !== "VERIFIED" && data.contractor?.isActive && <button className="btn-secondary" onClick={() => start(c.kind, c.month)}>{c.status === "REJECTED" ? "Resubmit" : "Correct"}</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <Card title="Your licences" subtitle={data.headcount ? `${data.headcount.total} workers deployed in ${data.headcount.month}` : undefined}>
            {data.licences.length === 0 ? <EmptyState title="No licences on record" hint="Share your CLRA licence, PF and ESI codes with the company HR" /> : (
              <ul className="divide-y divide-slate-100 text-sm">
                {data.licences.map((l) => (
                  <li key={l.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span>{l.kindLabel} <span className="font-mono text-xs text-slate-500">{l.number}</span>{l.plant ? <span className="text-xs text-slate-400"> · {l.plant}</span> : null}{l.maxWorkers ? <span className="text-xs text-slate-400"> · up to {l.maxWorkers} workers</span> : null}</span>
                    <span className="flex items-center gap-2 text-xs">
                      {l.validTo && <span className="text-slate-500">valid to {l.validTo}</span>}
                      <Badge tone={STATUS_TONE[l.status] ?? "slate"}>{l.status === "EXPIRING" ? `${l.daysLeft} days left` : l.status === "EXPIRED" ? "Expired" : l.status === "VALID" ? "Valid" : "No expiry"}</Badge>
                      <ProofCell documentId={l.documentId} target={{ licenceId: l.id }} expiry={l.validTo} canUpload={!l.verified && !!data.contractor?.isActive} label={`${l.kindLabel} ${l.number}`} onUploaded={load} />
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </>
      )}

      <Modal open={open} onClose={() => { if (!busy) setOpen(false); }} title="Submit a challan">
        <div className="space-y-3 text-sm text-slate-600">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Kind">
              <select className="input" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                {(data?.kinds ?? ["PF", "ESI"]).map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
            </Field>
            <Field label="Wage month"><input className="input" type="month" value={form.month} max={data?.month} onChange={(e) => setForm({ ...form, month: e.target.value })} /></Field>
            <Field label="Amount paid"><input className="input" type="number" min={1} step="0.01" value={form.amount} onChange={(e) => setForm({ ...form, amount: e.target.value })} /></Field>
            <Field label="Workers covered"><input className="input" type="number" min={0} step={1} value={form.workerCount} onChange={(e) => setForm({ ...form, workerCount: e.target.value })} /></Field>
            <Field label="Challan / TRRN reference"><input className="input" value={form.challanRef} maxLength={60} onChange={(e) => setForm({ ...form, challanRef: e.target.value })} /></Field>
            <Field label="Paid on"><input className="input" type="date" value={form.paidOn} max={data?.today} onChange={(e) => setForm({ ...form, paidOn: e.target.value })} /></Field>
            <Field label="Challan copy (PDF, JPEG or PNG, up to 3 MB)" hint="Optional now; you can upload it from the table later">
              <input className="input" type="file" accept={PROOF_ACCEPT} onChange={(e) => setProof(e.target.files?.[0] ?? null)} />
            </Field>
          </div>
          <p className="text-xs text-slate-500">Submitting again for the same kind and month replaces an unverified or rejected challan.</p>
          {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" disabled={busy} onClick={() => setOpen(false)}>Back</button>
            <button className="btn-primary" disabled={busy || !valid} onClick={submit}>{busy ? "Working..." : "Submit"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
