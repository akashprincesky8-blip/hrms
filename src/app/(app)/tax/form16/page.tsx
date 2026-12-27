"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { FileText, Upload } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtInstantDate } from "@/lib/utils";

type Status = "DRAFT" | "RELEASED" | "WITHDRAWN";
interface Person { id: string; employeeCode: string; name: string; pan: string | null }
interface ManagedForm {
  id: string; fy: string; status: Status; certificateNo: string | null; hasPartA: boolean; partAUploadedAt: string | null;
  partBGeneratedAt: string | null; releasedAt: string | null; approval: { id: string; status: string } | null; blockers: string[]; employee: Person;
}
interface ManageData { view: "manage"; fy: string; current: string; yearEnded: boolean; forms: ManagedForm[]; candidates: Person[]; canManage: true }
interface MineData { view: "mine"; forms: { id: string; fy: string; certificateNo: string | null; releasedAt: string | null; hasPartA: boolean }[]; canManage: boolean }

const STATUS_TONE: Record<Status, "slate" | "green" | "red"> = { DRAFT: "slate", RELEASED: "green", WITHDRAWN: "red" };
const STATUS_LABEL: Record<Status, string> = { DRAFT: "Draft", RELEASED: "Released", WITHDRAWN: "Withdrawn" };
const shift = (fy: string, n: number) => { const s = Number(fy.slice(0, 4)) + n; return `${s}-${String((s + 1) % 100).padStart(2, "0")}`; };

export default function Form16Page() {
  const [view, setView] = useState<"manage" | "mine">("manage");
  const [fy, setFy] = useState("");
  const [data, setData] = useState<ManageData | MineData | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const q = new URLSearchParams();
    if (view === "mine") q.set("view", "mine");
    if (fy) q.set("fy", fy);
    try {
      setData(await api<ManageData | MineData>(`/api/tax/form16?${q}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [view, fy]);
  useEffect(() => { void load(); }, [load]);

  const canManage = data?.canManage ?? false;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-lg font-semibold text-slate-800"><FileText size={18} /> Form 16</h1>
          <p className="text-sm text-slate-500">Part A is the certificate from TRACES. Part B is prepared by the employer from payroll records.</p>
        </div>
        {canManage && (
          <div className="flex rounded-lg border border-slate-200 bg-white p-0.5 text-sm" role="tablist">
            {(["manage", "mine"] as const).map((t) => (
              <button key={t} type="button" role="tab" aria-selected={view === t} onClick={() => setView(t)}
                className={`rounded-md px-3 py-1.5 ${view === t ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50"}`}>
                {t === "manage" ? "Prepare and release" : "My Form 16"}
              </button>
            ))}
          </div>
        )}
      </div>
      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {!data && !error && <Spinner />}
      {data?.view === "mine" && <Mine data={data} />}
      {data?.view === "manage" && <Manage data={data} setFy={setFy} reload={load} />}
    </div>
  );
}

function Mine({ data }: { data: MineData }) {
  return (
    <Card title="My Form 16">
      {data.forms.length === 0 ? <EmptyState title="No Form 16 released yet" hint="HR releases Form 16 after the financial year ends and the TRACES certificate is available." /> : (
        <ul className="divide-y divide-slate-100">
          {data.forms.map((f) => (
            <li key={f.id} className="flex flex-wrap items-center justify-between gap-2 py-3 text-sm">
              <div>
                <p className="font-medium text-slate-800">FY {f.fy}</p>
                <p className="text-xs text-slate-500">Certificate {f.certificateNo ?? "—"} · released {fmtInstantDate(f.releasedAt)}</p>
              </div>
              <Link className="btn-primary" href={`/tax/form16/${f.id}`}>Open</Link>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

function Manage({ data, setFy, reload }: { data: ManageData; setFy: (fy: string) => void; reload: () => Promise<void> }) {
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [upload, setUpload] = useState<ManagedForm | null>(null);
  const [withdraw, setWithdraw] = useState<ManagedForm | null>(null);

  async function generate(ids: string[]) {
    setBusy(true);
    try {
      const res = await post<{ generated: number; failed: number; results: { ok: boolean; error?: string; employeeId: string }[] }>("/api/tax/form16", { action: "generate", fy: data.fy, employeeIds: ids });
      if (res.failed) toast.error(`${res.generated} prepared, ${res.failed} not: ${res.results.find((r) => !r.ok)?.error}`);
      else toast.success(`Part B prepared for ${res.generated}`);
      setSelected([]);
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not prepare Part B");
    } finally {
      setBusy(false);
    }
  }

  async function requestRelease(f: ManagedForm) {
    setBusy(true);
    try {
      await patch(`/api/tax/form16/${f.id}`, { action: "request-release" });
      toast.success("Sent for release approval");
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not request release");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <select className="input w-auto" value={data.fy} onChange={(e) => setFy(e.target.value)} aria-label="Financial year">
          {[shift(data.current, -3), shift(data.current, -2), shift(data.current, -1), data.current].map((o) => <option key={o} value={o}>FY {o}</option>)}
        </select>
        {!data.yearEnded && <span className="text-xs text-amber-700">FY {data.fy} has not ended: Form 16 can be prepared from 1 April {Number(data.fy.slice(0, 4)) + 1}.</span>}
      </div>

      <Card title="Form 16 for the year" subtitle="Release needs the TRACES Part A, its certificate number and Part B, then an approval.">
        {data.forms.length === 0 ? <EmptyState title="None prepared yet" /> : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead><tr className="text-left text-xs text-slate-500"><th className="py-2">Employee</th><th>PAN</th><th>Status</th><th>Part A</th><th>Part B</th><th /></tr></thead>
              <tbody className="divide-y divide-slate-100">
                {data.forms.map((f) => {
                  const pending = f.approval?.status === "PENDING";
                  return (
                    <tr key={f.id}>
                      <td className="py-2"><span className="font-medium text-slate-800">{f.employee.name}</span> <span className="text-xs text-slate-500">{f.employee.employeeCode}</span></td>
                      <td className="font-mono text-xs">{f.employee.pan ?? <span className="text-red-600">missing</span>}</td>
                      <td><Badge tone={STATUS_TONE[f.status]}>{STATUS_LABEL[f.status]}</Badge>{pending && <span className="ml-1"><Badge tone="blue">Awaiting approval</Badge></span>}</td>
                      <td className="text-xs">{f.hasPartA ? <>Uploaded · {f.certificateNo}</> : <span className="text-amber-700">Not uploaded</span>}</td>
                      <td className="text-xs">{f.partBGeneratedAt ? fmtInstantDate(f.partBGeneratedAt) : <span className="text-amber-700">Not prepared</span>}</td>
                      <td className="py-2">
                        <div className="flex flex-wrap justify-end gap-1">
                          <Link className="btn-secondary" href={`/tax/form16/${f.id}`}>View</Link>
                          {f.status !== "RELEASED" && !pending && <button type="button" className="btn-secondary" disabled={busy} onClick={() => setUpload(f)}><Upload size={14} /> Part A</button>}
                          {f.status !== "RELEASED" && !pending && <button type="button" className="btn-secondary" disabled={busy} onClick={() => generate([f.employee.id])}>Re-prepare Part B</button>}
                          {f.status === "DRAFT" && !pending && <button type="button" className="btn-primary" disabled={busy || f.blockers.length > 0} title={f.blockers.length ? `First: ${f.blockers.join(", ")}` : undefined} onClick={() => requestRelease(f)}>Request release</button>}
                          {f.status === "RELEASED" && <button type="button" className="btn-danger" disabled={busy} onClick={() => setWithdraw(f)}>Withdraw</button>}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      <Card title="Employees with payroll and no Form 16" subtitle="Prepare Part B from completed and approved payroll for the year.">
        {data.candidates.length === 0 ? <EmptyState title={data.forms.length === 0 ? `No approved payroll in FY ${data.fy}` : "Everyone with payroll this year has a Form 16 record"} /> : (
          <>
            <div className="mb-2 flex items-center gap-2">
              <label className="flex items-center gap-1.5 text-xs text-slate-600">
                <input type="checkbox" checked={selected.length === data.candidates.length} onChange={(e) => setSelected(e.target.checked ? data.candidates.slice(0, 200).map((c) => c.id) : [])} /> Select all
              </label>
              <button type="button" className="btn-primary" disabled={busy || !selected.length || !data.yearEnded} onClick={() => generate(selected)}>Prepare Part B ({selected.length})</button>
            </div>
            <ul className="grid gap-1 text-sm sm:grid-cols-2 lg:grid-cols-3">
              {data.candidates.map((c) => (
                <li key={c.id}>
                  <label className="flex items-center gap-2">
                    <input type="checkbox" checked={selected.includes(c.id)} onChange={(e) => setSelected(e.target.checked ? [...selected, c.id] : selected.filter((x) => x !== c.id))} />
                    {c.name} <span className="text-xs text-slate-500">{c.employeeCode} · {c.pan ?? "no PAN"}</span>
                  </label>
                </li>
              ))}
            </ul>
          </>
        )}
      </Card>

      {upload && <PartAModal form={upload} onClose={() => setUpload(null)} onDone={async () => { setUpload(null); await reload(); }} />}
      {withdraw && <WithdrawModal form={withdraw} onClose={() => setWithdraw(null)} onDone={async () => { setWithdraw(null); await reload(); }} />}
    </div>
  );
}

function PartAModal({ form, onClose, onDone }: { form: ManagedForm; onClose: () => void; onDone: () => Promise<void> }) {
  const [file, setFile] = useState<File | null>(null);
  const [certificateNo, setCertificateNo] = useState(form.certificateNo ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (!file) { setError("Choose the Part A PDF downloaded from TRACES"); return; }
    setBusy(true);
    setError(null);
    try {
      // Stored like every other employee document (encrypted), then attached to the Form 16.
      const body = new FormData();
      body.set("file", file);
      body.set("category", `Form 16 Part A FY ${form.fy}`);
      body.set("type", "CERTIFICATE");
      body.set("code", form.employee.employeeCode);
      const res = await fetch("/api/documents", { method: "POST", body });
      const uploaded = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(uploaded.error || "Upload failed");
      await patch(`/api/tax/form16/${form.id}`, { action: "attach-part-a", documentId: uploaded.id, certificateNo });
      toast.success("Part A attached");
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not attach Part A");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal open onClose={() => !busy && onClose()} title={`TRACES Part A: ${form.employee.name}, FY ${form.fy}`}>
      <div className="space-y-3">
        <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-900">Upload the Part A PDF exactly as downloaded from TRACES. This system never creates Part A.</p>
        <Field label="Part A PDF *"><input type="file" accept="application/pdf" className="input" onChange={(e) => setFile(e.target.files?.[0] ?? null)} /></Field>
        <Field label="Certificate number *" hint="As printed on Part A"><input className="input uppercase" maxLength={20} value={certificateNo} onChange={(e) => setCertificateNo(e.target.value.toUpperCase())} /></Field>
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="btn-primary" disabled={busy} onClick={save}>{busy ? "Uploading…" : "Upload and attach"}</button>
        </div>
      </div>
    </Modal>
  );
}

function WithdrawModal({ form, onClose, onDone }: { form: ManagedForm; onClose: () => void; onDone: () => Promise<void> }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function confirm() {
    setBusy(true);
    try {
      await patch(`/api/tax/form16/${form.id}`, { action: "withdraw", reason });
      toast.success("Form 16 withdrawn");
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not withdraw");
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open onClose={() => !busy && onClose()} title={`Withdraw Form 16: ${form.employee.name}`}>
      <div className="space-y-3">
        <p className="text-sm text-slate-600">The employee can no longer open it and is told why. Upload a corrected Part A or prepare Part B again, then request release.</p>
        <Field label="Reason *"><input className="input" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-secondary" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="button" className="btn-danger" disabled={busy} onClick={confirm}>Withdraw</button>
        </div>
      </div>
    </Modal>
  );
}
