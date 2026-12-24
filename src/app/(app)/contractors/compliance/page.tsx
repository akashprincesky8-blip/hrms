"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, BadgeCheck, CheckCircle2, FileCheck2, Pencil, Plus, ShieldAlert, Trash2, XCircle } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, StatCard, toast } from "@/components/ui";
import { fmtMoney } from "@/lib/utils";
import { ProofCell } from "../_parts/proof";

type LicenceStatus = "VALID" | "EXPIRING" | "EXPIRED" | "NO_EXPIRY";
interface Licence {
  id: string; kind: string; kindLabel: string; number: string; locationId: string | null; plant: string | null;
  issuedOn: string | null; validTo: string | null; maxWorkers: number | null; verified: boolean; status: LicenceStatus; daysLeft: number | null; inForce: boolean; documentId: string | null;
}
interface Warning { type: string; message: string }
interface Row {
  contractor: { id: string; name: string; isActive: boolean };
  licences: Licence[];
  headcount: { month: string; total: number; byPlant: { locationId: string | null; plant: string; count: number }[] };
  challanGaps: { month: string; kind: string; state: string }[];
  pendingChallans: number;
  warnings: Warning[];
  status: "OK" | "WATCH" | "ACTION";
}
interface Overview {
  today: string; month: string; checkedMonths: string[]; expiringDays: number; clraThreshold: number; rows: Row[];
  plants: { id: string; name: string }[];
  licenceKinds: { value: string; label: string }[];
  totals: { contractors: number; action: number; breaches: number; expired: number; expiring: number; missingChallans: number; pendingChallans: number };
}
interface Challan {
  id: string; contractorId: string; contractorName: string | null; kind: string; month: string; amount: number; workerCount: number; rosterSize: number | null;
  challanRef: string; paidOn: string; status: string; remarks: string | null; dueOn: string; late: boolean; documentId: string | null;
}
type LicenceForm = { contractorId: string; kind: string; number: string; locationId: string; issuedOn: string; validTo: string; maxWorkers: string };
type Pending =
  | { kind: "licence"; licence: Licence | null; contractorId: string }
  | { kind: "delete"; licence: Licence }
  | { kind: "review"; challan: Challan; decision: "verify" | "reject" };

const LICENCE_TONE: Record<LicenceStatus, "green" | "amber" | "red" | "slate"> = { VALID: "green", EXPIRING: "amber", EXPIRED: "red", NO_EXPIRY: "slate" };
const ROW_TONE = { OK: "green", WATCH: "amber", ACTION: "red" } as const;
const ROW_LABEL = { OK: "Compliant", WATCH: "Watch", ACTION: "Action needed" } as const;

export default function ContractorCompliancePage() {
  const [days, setDays] = useState(30);
  const [data, setData] = useState<Overview | null>(null);
  const [challans, setChallans] = useState<Challan[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending | null>(null);
  const [form, setForm] = useState<LicenceForm>({ contractorId: "", kind: "CLRA_LICENCE", number: "", locationId: "", issuedOn: "", validTo: "", maxWorkers: "" });
  const [remarks, setRemarks] = useState("");
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [overview, list] = await Promise.all([
        api<Overview>(`/api/contractors/compliance?days=${days}`),
        api<{ challans: Challan[] }>("/api/contractors/compliance/challans?status=SUBMITTED"),
      ]);
      setData(overview);
      setChallans(list.challans);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load compliance");
    }
  }, [days]);
  useEffect(() => { void load(); }, [load]);

  function openLicence(contractorId: string, licence: Licence | null) {
    setForm(licence
      ? { contractorId, kind: licence.kind, number: licence.number, locationId: licence.locationId ?? "", issuedOn: licence.issuedOn ?? "", validTo: licence.validTo ?? "", maxWorkers: licence.maxWorkers?.toString() ?? "" }
      : { contractorId, kind: "CLRA_LICENCE", number: "", locationId: "", issuedOn: "", validTo: "", maxWorkers: "" });
    setActionError(null);
    setPending({ kind: "licence", licence, contractorId });
  }

  async function verifyLicence(licence: Licence) {
    try {
      await post(`/api/contractors/compliance/licences/${encodeURIComponent(licence.id)}`, { action: "verify" });
      toast.success("Licence verified");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not verify");
    }
  }

  async function confirm() {
    if (!pending) return;
    setBusy(true);
    setActionError(null);
    try {
      if (pending.kind === "licence") {
        const body = {
          kind: form.kind, number: form.number.trim(), locationId: form.locationId || null, issuedOn: form.issuedOn || null, validTo: form.validTo || null,
          maxWorkers: form.kind === "CLRA_LICENCE" && form.maxWorkers ? Number(form.maxWorkers) : null,
        };
        if (pending.licence) await patch(`/api/contractors/compliance/licences/${encodeURIComponent(pending.licence.id)}`, body);
        else await post("/api/contractors/compliance/licences", { contractorId: pending.contractorId, ...body });
      } else if (pending.kind === "delete") {
        await del(`/api/contractors/compliance/licences/${encodeURIComponent(pending.licence.id)}`);
      } else {
        await post(`/api/contractors/compliance/challans/${encodeURIComponent(pending.challan.id)}`, { action: pending.decision, remarks: remarks.trim() || undefined });
      }
      toast.success("Saved");
      setPending(null);
      setRemarks("");
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "Could not save");
    }
    setBusy(false);
  }

  const valid = !pending ? false
    : pending.kind === "licence" ? form.number.trim().length >= 2 && (form.kind !== "CLRA_LICENCE" || (!!form.validTo && Number(form.maxWorkers) >= 1))
    : pending.kind === "review" && pending.decision === "reject" ? remarks.trim().length >= 5 : true;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><ShieldAlert size={18} /> Contractor compliance</h1>
          <p className="text-sm text-slate-500">CLRA licences and worker limits, PF/ESI challans of labour providers. <Link href="/contractors" className="font-medium text-brand-700 hover:underline">Rosters</Link></p>
        </div>
        <Field label="Expiring within">
          <select className="input" aria-label="Expiring within" value={days} onChange={(e) => setDays(Number(e.target.value))}>
            {[15, 30, 60, 90].map((n) => <option key={n} value={n}>{n} days</option>)}
          </select>
        </Field>
      </div>
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {!data && !error && <Spinner />}
      {data && (
        <>
          <div className="grid gap-3 sm:grid-cols-4">
            <StatCard label="Providers needing action" value={data.totals.action} tone={data.totals.action ? "red" : "green"} hint={`of ${data.totals.contractors}`} />
            <StatCard label="Headcount breaches" value={data.totals.breaches} tone={data.totals.breaches ? "red" : "green"} />
            <StatCard label="Licences expired / expiring" value={`${data.totals.expired} / ${data.totals.expiring}`} tone={data.totals.expired ? "red" : data.totals.expiring ? "amber" : "green"} />
            <StatCard label="Challans missing / to verify" value={`${data.totals.missingChallans} / ${data.totals.pendingChallans}`} tone={data.totals.missingChallans ? "amber" : "brand"} hint={data.checkedMonths.length ? `Months checked: ${data.checkedMonths[data.checkedMonths.length - 1]} to ${data.checkedMonths[0]}` : undefined} />
          </div>

          <Card title="Challans waiting for verification" subtitle="Compare the worker count with the roster for that month before verifying">
            {challans.length === 0 ? <EmptyState title="Nothing to verify" /> : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead className="text-xs text-slate-500"><tr><th className="py-2 pr-3">Provider</th><th className="py-2 pr-3">Challan</th><th className="py-2 pr-3">Amount</th><th className="py-2 pr-3">Workers</th><th className="py-2 pr-3">Paid</th><th className="py-2 pr-3">Proof</th><th /></tr></thead>
                  <tbody className="divide-y divide-slate-100">
                    {challans.map((c) => (
                      <tr key={c.id}>
                        <td className="py-2 pr-3 font-medium text-slate-800">{c.contractorName}</td>
                        <td className="py-2 pr-3 text-xs text-slate-600">{c.kind} · {c.month}<p className="text-slate-400">{c.challanRef}</p></td>
                        <td className="py-2 pr-3">{fmtMoney(c.amount)}</td>
                        <td className="py-2 pr-3 text-xs">{c.workerCount}{c.rosterSize != null && c.rosterSize !== c.workerCount && <p className="text-amber-700">Roster: {c.rosterSize}</p>}</td>
                        <td className="py-2 pr-3 text-xs text-slate-600">{c.paidOn}{c.late && <p className="text-amber-700">After due date {c.dueOn}</p>}</td>
                        <td className="py-2 pr-3"><ProofCell documentId={c.documentId} target={{ challanId: c.id }} contractorId={c.contractorId} canUpload label={`${c.kind} challan ${c.month}`} onUploaded={load} /></td>
                        <td className="py-2 text-right">
                          <div className="flex justify-end gap-1">
                            <button className="btn-primary" onClick={() => { setRemarks(""); setActionError(null); setPending({ kind: "review", challan: c, decision: "verify" }); }}><CheckCircle2 size={14} /> Verify</button>
                            <button className="btn-secondary" onClick={() => { setRemarks(""); setActionError(null); setPending({ kind: "review", challan: c, decision: "reject" }); }}><XCircle size={14} /> Reject</button>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          {data.rows.length === 0 && <Card><EmptyState title="No labour providers yet" hint="Add providers on the Contractors page" /></Card>}
          {data.rows.map((row) => (
            <Card key={row.contractor.id} title={row.contractor.name} subtitle={`${row.headcount.total} workers deployed in ${row.headcount.month}${row.headcount.byPlant.length > 1 ? `: ${row.headcount.byPlant.map((p) => `${p.plant} ${p.count}`).join(", ")}` : ""}${row.contractor.isActive ? "" : " · inactive"}`}
              action={<div className="flex items-center gap-2"><Badge tone={ROW_TONE[row.status]}>{ROW_LABEL[row.status]}</Badge><button className="btn-secondary" onClick={() => openLicence(row.contractor.id, null)}><Plus size={14} /> Licence</button></div>}>
              {row.warnings.length > 0 && (
                <ul className="mb-3 space-y-1 text-sm">
                  {row.warnings.map((w, i) => <li key={i} className="flex items-start gap-2 text-amber-800"><AlertTriangle size={14} className="mt-0.5 shrink-0" /> {w.message}</li>)}
                </ul>
              )}
              {row.licences.length === 0 ? <EmptyState title="No licences recorded" /> : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="text-xs text-slate-500"><tr><th className="py-2 pr-3">Licence</th><th className="py-2 pr-3">Number</th><th className="py-2 pr-3">Plant</th><th className="py-2 pr-3">Valid</th><th className="py-2 pr-3">Max workers</th><th className="py-2 pr-3">Status</th><th className="py-2 pr-3">Proof</th><th /></tr></thead>
                    <tbody className="divide-y divide-slate-100">
                      {row.licences.map((l) => (
                        <tr key={l.id}>
                          <td className="py-2 pr-3">{l.kindLabel}</td>
                          <td className="py-2 pr-3 font-mono text-xs">{l.number}</td>
                          <td className="py-2 pr-3 text-xs">{l.plant ?? "All plants"}</td>
                          <td className="py-2 pr-3 text-xs">{l.issuedOn ?? "—"} to {l.validTo ?? "no end"}</td>
                          <td className="py-2 pr-3 text-xs">{l.maxWorkers ?? "—"}</td>
                          <td className="py-2 pr-3">
                            <Badge tone={LICENCE_TONE[l.status]}>{l.status === "EXPIRING" ? `${l.daysLeft} days left` : l.status === "NO_EXPIRY" ? "No expiry" : l.status === "VALID" ? "Valid" : "Expired"}</Badge>
                            <p className="mt-0.5 text-xs">{l.verified ? <span className="text-emerald-700">Verified</span> : <span className="text-slate-400">Not verified</span>}</p>
                          </td>
                          <td className="py-2 pr-3"><ProofCell documentId={l.documentId} target={{ licenceId: l.id }} contractorId={row.contractor.id} expiry={l.validTo} canUpload label={`${l.kindLabel} ${l.number}`} onUploaded={load} /></td>
                          <td className="py-2 text-right">
                            <div className="flex justify-end gap-1">
                              {!l.verified && <button className="btn-secondary" aria-label="Verify licence" onClick={() => void verifyLicence(l)}><BadgeCheck size={14} /></button>}
                              <button className="btn-secondary" aria-label="Edit licence" onClick={() => openLicence(row.contractor.id, l)}><Pencil size={14} /></button>
                              <button className="btn-secondary" aria-label="Delete licence" onClick={() => { setActionError(null); setPending({ kind: "delete", licence: l }); }}><Trash2 size={14} /></button>
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {row.challanGaps.length > 0 && <p className="mt-3 flex items-center gap-1 text-xs text-slate-500"><FileCheck2 size={13} /> Challans owed: {row.challanGaps.map((g) => `${g.kind} ${g.month}${g.state === "REJECTED" ? " (rejected)" : ""}`).join(", ")}</p>}
            </Card>
          ))}
        </>
      )}

      <Modal open={!!pending} onClose={() => { if (!busy) setPending(null); }} title={
        pending?.kind === "licence" ? (pending.licence ? "Edit licence" : "Add licence") : pending?.kind === "delete" ? "Delete licence?" :
        pending?.kind === "review" ? `${pending.decision === "verify" ? "Verify" : "Reject"} ${pending.challan.kind} challan for ${pending.challan.month}` : ""
      }>
        <div className="space-y-3 text-sm text-slate-600">
          {pending?.kind === "licence" && data && (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Kind">
                <select className="input" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                  {data.licenceKinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
                </select>
              </Field>
              <Field label="Number"><input className="input" value={form.number} maxLength={80} onChange={(e) => setForm({ ...form, number: e.target.value })} /></Field>
              <Field label="Plant (optional)" hint="Leave empty for a licence that covers every plant">
                <select className="input" value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value })}>
                  <option value="">All plants</option>
                  {data.plants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </Field>
              {form.kind === "CLRA_LICENCE" && <Field label="Most workers allowed"><input className="input" type="number" min={1} value={form.maxWorkers} onChange={(e) => setForm({ ...form, maxWorkers: e.target.value })} /></Field>}
              <Field label="Issued on (optional)"><input className="input" type="date" value={form.issuedOn} onChange={(e) => setForm({ ...form, issuedOn: e.target.value })} /></Field>
              <Field label={form.kind === "CLRA_LICENCE" ? "Valid to" : "Valid to (optional)"}><input className="input" type="date" value={form.validTo} onChange={(e) => setForm({ ...form, validTo: e.target.value })} /></Field>
              {pending.licence?.verified && <p className="text-xs text-amber-700 sm:col-span-2">Saving changes clears the verification; verify the licence again afterwards.</p>}
            </div>
          )}
          {pending?.kind === "delete" && <p>{pending.licence.kindLabel} {pending.licence.number} is removed from the provider&apos;s compliance record.</p>}
          {pending?.kind === "review" && (
            <>
              <p>{pending.challan.contractorName}: {fmtMoney(pending.challan.amount)} for {pending.challan.workerCount} workers, ref {pending.challan.challanRef}, paid {pending.challan.paidOn}.</p>
              <Field label={pending.decision === "reject" ? "Reason for the provider (at least 5 characters)" : "Remarks (optional)"}>
                <textarea className="input min-h-[70px]" value={remarks} maxLength={500} onChange={(e) => setRemarks(e.target.value)} />
              </Field>
            </>
          )}
          {actionError && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{actionError}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" disabled={busy} onClick={() => setPending(null)}>Back</button>
            <button className="btn-primary" disabled={busy || !valid} onClick={confirm}>{busy ? "Working..." : "Confirm"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
