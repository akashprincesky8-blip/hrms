"use client";

import { useEffect, useState } from "react";
import { Download, Plus, Users } from "lucide-react";
import { api, post, downloadCsv } from "@/lib/client";
import { Card, EmptyState, Modal, Field, Spinner, Badge } from "@/components/ui";
import ProviderLogins from "@/components/provider-logins";
import { currentMonth, fmtDate, fmtMoney, fmtMinutes } from "@/lib/utils";
import { SUPPLIER_INVOICE_GRACE_DAYS } from "@/lib/billing";

type Provider = {
  id: string;
  name: string;
  contactPerson: string | null;
  phone: string | null;
  licenseNo: string | null;
  isActive: boolean;
};
type Worker = {
  workerId: string;
  code: string;
  name: string;
  department: string;
  workedDays: number;
  absent: number;
  leave: number;
  otMinutes: number;
  net: string | null;
  gross: string | null;
  deductions: string | null;
  otPay: string | null;
  status: string;
};
const money = (value: string | null) => (value === null ? "—" : fmtMoney(value));
type Invoice = { id: string; contractorId: string; number: string; month: string; date: string; taxable: string; gst: string; other: string; total: string; status: string; preparedBy: string; note: string | null; paymentRef: string | null; paidAt: string | null; reconciled: { employeeId: string; grossPaid: string; employerCost: string }[] };
function SupplierInvoices({ contractorId, month }: { contractorId: string; month: string }) {
  const [list, setList] = useState<Invoice[]>([]);
  const [admin, setAdmin] = useState(false);
  const [me, setMe] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [reload, setReload] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    api<{ invoices: Invoice[]; rows: { id: string; name: string; paid: boolean }[]; admin: boolean; sub: string }>(`/api/contractors/invoices?${new URLSearchParams({ month, id: contractorId })}`, { signal: controller.signal })
      .then((data) => { if (!controller.signal.aborted) { setList(data.invoices); setAdmin(data.admin); setMe(data.sub); } })
      .catch((e) => { if (!controller.signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [contractorId, month, reload]);
  async function act(payload: object) {
    setError(""); setNotice("");
    const action = (payload as { action?: string }).action;
    const done = action === "create" ? "Invoice recorded — waiting for an administrator's review." : action === "review" ? "Invoice approved." : action === "pay" ? "Payment recorded." : "Invoice updated.";
    try { await post("/api/contractors/invoices", payload); setNotice(done); setReload((n) => n + 1); return true; }
    catch (e) { setError(e instanceof Error ? e.message : "Update failed"); return false; }
  }
  const digits = (v: string) => Number(v).toLocaleString("en-IN", { maximumFractionDigits: 2 });
  return <Card title="Supplier invoices" subtitle="Separate from employee pay. GST needs the provider's GSTIN in the company's own state, its licence and paid employee payroll. One approved invoice per month unless marked supplementary. No payment is sent from here.">
    {error && <p role="alert" className="mb-2 text-sm text-red-700">{error}</p>}
    {notice && <p role="status" className="mb-2 text-sm text-emerald-700">{notice}</p>}
    <div className="overflow-x-auto"><table className="w-full whitespace-nowrap"><thead><tr>{["Number","Date","Taxable","GST","Total","Status","Payment",""].map((h) => <th className="th" key={h}>{h}</th>)}</tr></thead><tbody>
      {list.map((r) => <tr key={r.id}><td className="td font-medium">{r.number}</td><td className="td">{fmtDate(r.date)}</td><td className="td">{digits(r.taxable)}</td><td className="td">{digits(r.gst)}</td><td className="td font-bold">{digits(r.total)}</td><td className="td"><Badge>{r.status}</Badge></td><td className="td">{r.paymentRef ?? "—"}{r.reconciled.length > 0 && <div className="text-xs text-slate-500" title="Reconciled employee payroll">{r.reconciled.length} reconciled · gross {digits(r.reconciled.reduce((n, x) => n + Number(x.grossPaid), 0).toString())} · employer cost {digits(r.reconciled.reduce((n, x) => n + Number(x.employerCost), 0).toString())}</div>}</td><td className="td"><a className="btn-secondary" href={`/api/contractors/invoices/pdf?id=${r.id}`} target="_blank" rel="noreferrer" download>PDF</a></td></tr>)}
      {!list.length && <tr><td className="td text-slate-500" colSpan={8}>No supplier invoices recorded for this provider.</td></tr>}
    </tbody></table></div>
    <details className="mt-3 text-sm"><summary className="cursor-pointer font-medium">Record a provider invoice</summary>
      <form className="mt-2 grid items-end gap-2 sm:grid-cols-3" onSubmit={async (e) => { e.preventDefault(); const form = e.currentTarget; const fd = new FormData(form); if (await act({ action: "create", contractorId, month, number: fd.get("number"), date: fd.get("date"), taxable: Number(fd.get("taxable")), gst: Number(fd.get("gst")), other: Number(fd.get("other") || 0), ...(String(fd.get("supplierGstin") || "").trim() ? { supplierGstin: String(fd.get("supplierGstin")).trim().toUpperCase() } : {}) })) form.reset(); }}>
        <Field label="Provider invoice number"><input name="number" required maxLength={60} className="input" /></Field>
        <Field label="Invoice date" hint={`In ${month} or up to ${SUPPLIER_INVOICE_GRACE_DAYS} days after it`}><input name="date" required type="date" className="input" /></Field>
        <Field label="Taxable value (₹)"><input name="taxable" required type="number" step="0.01" min="0" className="input" /></Field>
        <Field label="GST (₹)"><input name="gst" required defaultValue="0" type="number" step="0.01" min="0" className="input" /></Field>
        <Field label="Other charges (₹)"><input name="other" defaultValue="0" type="number" step="0.01" min="0" className="input" /></Field>
        <Field label="Provider GSTIN (when GST is charged)"><input name="supplierGstin" maxLength={15} className="input uppercase" placeholder="Uses the provider's GST licence if empty" /></Field>
        <button className="btn-primary">Record invoice</button>
      </form></details>
    {(() => { const actionable = list.filter((r) => admin && (r.status === "APPROVED" || (r.status === "PENDING" && r.preparedBy !== me))); const waiting = list.filter((r) => r.status === "PENDING" && !actionable.includes(r)); return <>
    {waiting.length > 0 && <p className="mt-3 text-xs text-slate-500">{waiting.map((r) => r.number).join(", ")} — waiting for review by an administrator other than the one who recorded it.</p>}
    {actionable.length > 0 && <div className="mt-3 grid gap-2">{actionable.map((r) => <form key={r.id} className="flex flex-wrap items-end gap-2 rounded-lg bg-slate-50 p-2 text-sm" onSubmit={async (e) => { e.preventDefault(); const fd = new FormData(e.currentTarget); const note = String(fd.get("note") || ""); if (r.status === "PENDING") { if (!admin) return setError("Only an administrator can review this invoice"); const approve = ((e.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null)?.value !== "reject"; if (!approve && !window.confirm(`Reject ${r.number}? The provider sees it as rejected with your note.`)) return; await act({ action: "review", id: r.id, approve, note: note || "Verified", ...(approve ? { supplementary: fd.get("supplementary") === "on" } : {}) }); } else await act({ action: "pay", id: r.id, reference: String(fd.get("reference")), paidOn: String(fd.get("paidOn")) }); }}>
      <span className="font-medium">{r.number} · {r.status}</span>
      {r.status === "PENDING" ? <><Field label="Review note"><input name="note" className="input" minLength={3} required /></Field>{list.some((x) => x.id !== r.id && x.month === r.month && (x.status === "APPROVED" || x.status === "PAID")) && <label className="flex items-center gap-1.5 text-xs text-amber-800"><input type="checkbox" name="supplementary" /> Supplementary to the invoice already approved for this month</label>}</> : <><Field label="Bank reference"><input name="reference" required minLength={3} className="input" /></Field><Field label="Paid on"><input name="paidOn" type="date" required className="input" /></Field></>}
      {r.status === "PENDING" ? <><button className="btn-secondary" value="approve">Approve invoice</button><button className="btn-secondary !text-red-700" value="reject">Reject invoice</button></> : <button className="btn-secondary">Record payment</button>}
    </form>)}</div>}</>; })()}
  </Card>;
}

export default function Contractors() {
  const [id, setId] = useState("");
  const [month, setMonth] = useState(currentMonth());
  const [providers, setProviders] = useState<Provider[]>([]);
  const [workers, setWorkers] = useState<Worker[]>([]);
  const [editor, setEditor] = useState<Provider | "new" | null>(null);
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [canManage, setCanManage] = useState(false);
  const selected = providers.find((p) => p.id === id);
  const editing = editor && editor !== "new" ? editor : null;
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    setWorkers([]);
    api<{ contractors: Provider[]; workers: Worker[]; canManageLogins?: boolean }>(`/api/contractors?${new URLSearchParams({ month, id })}`, {
      signal: controller.signal,
    })
      .then((data) => {
        if (controller.signal.aborted) return;
        setProviders(data.contractors);
        // Provider logins follow contractors.manage (company-wide grant), as the API does.
        setCanManage(data.canManageLogins === true);
        if (!id && data.contractors.length) setId(data.contractors[0].id);
        setWorkers(data.workers);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [id, month, reload]);

  async function save(input: object) {
    setSaving(true);
    setError("");
    setMessage("");
    try {
      const result = await post<{ id: string }>("/api/contractors", { id, month, ...input });
      setEditor(null);
      setId(result.id);
      setReload((n) => n + 1);
      setMessage("Contractor records updated.");
      window.dispatchEvent(new Event("hrms:contractors-changed"));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Contractors</h1>
          <p className="text-sm text-slate-500">Labour providers, monthly rosters and employee payroll</p>
        </div>
        <button
          className="btn-primary"
          onClick={() => {
            setError("");
            setEditor("new");
          }}
        >
          <Plus size={16} /> Add contractor
        </button>
      </div>
      <div className="flex flex-wrap gap-3">
        <select
          aria-label="Contractor"
          className="input min-w-0 flex-1"
          value={id}
          disabled={saving}
          onChange={(e) => {
            setId(e.target.value);
            setWorkers([]);
            setMessage("");
          }}
        >
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {!p.isActive ? " · Inactive" : ""}
            </option>
          ))}
        </select>
        <input
          type="month"
          aria-label="Roster month"
          className="input w-44"
          value={month}
          disabled={saving}
          onChange={(e) => {
            if (e.target.value) {
              setWorkers([]);
              setMonth(e.target.value);
              setMessage("");
            }
          }}
        />
        <button
          className="btn-secondary"
          disabled={!workers.length || loading}
          onClick={() => downloadCsv(`workers-${id}-${month}.csv`, workers)}
        >
          <Download size={15} /> Export CSV
        </button>
      </div>
      {error && !editor && (
        <p role="alert" className="text-sm text-red-700">
          {error}
        </p>
      )}
      {message && (
        <p role="status" className="text-sm text-emerald-700">
          {message}
        </p>
      )}
      {loading ? (
        <Spinner />
      ) : !selected ? (
        <EmptyState title="No contractors" hint="Add your first labour provider to start a roster." />
      ) : (
        <>
          <Card title={selected.name}>
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <span>
                {selected.contactPerson || "No contact"} · {selected.phone || "No phone"} · Licence{" "}
                {selected.licenseNo || "not recorded"}
              </span>
              <button
                className="btn-secondary"
                disabled={saving}
                onClick={() => {
                  setError("");
                  setEditor(selected);
                }}
              >
                Edit
              </button>
              <button
                className="btn-secondary"
                disabled={saving}
                onClick={() => save({ action: "activate", active: !selected.isActive })}
              >
                {selected.isActive ? "Deactivate" : "Activate"}
              </button>
            </div>
            {selected.isActive && (
              <form
                className="mt-4 flex flex-wrap items-center gap-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void save({ action: "assign", code: new FormData(e.currentTarget).get("code") });
                }}
              >
                <input
                  name="code"
                  className="input w-52"
                  aria-label="Contract employee code"
                  required
                  placeholder="Contract employee code"
                />
                <button className="btn-primary" disabled={saving}>
                  <Users size={15} /> Assign for {month}
                </button>
                <p className="text-xs text-slate-500">
                  Use a contract employee from Employees. One provider per worker per month.
                </p>
              </form>
            )}
          </Card>
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <Card title="Workers">{workers.length}</Card>
            <Card title="Worked days">{workers.reduce((n, w) => n + w.workedDays, 0)}</Card>
            <Card title="Overtime">{fmtMinutes(workers.reduce((n, w) => n + w.otMinutes, 0))}</Card>
            <Card title="Employee net pay">
              {workers.some((w) => w.net !== null)
                ? fmtMoney(workers.reduce((n, w) => n + Number(w.net), 0))
                : "—"}
            </Card>
          </div>
          <Card
            title="Monthly worker register"
            subtitle="Days are based on recorded attendance. Employee pay is not a contractor invoice."
          >
            {!workers.length ? (
              <EmptyState title="No assignments for this month" />
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full whitespace-nowrap">
                  <thead>
                    <tr>
                      {[
                        "Employee",
                        "Department",
                        "Worked",
                        "Absent",
                        "Leave",
                        "OT",
                        "Gross",
                        "OT pay",
                        "Deductions",
                        "Net pay",
                        "Payroll",
                        "Roster",
                      ].map((v) => (
                        <th className="th" key={v}>
                          {v}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {workers.map((w) => (
                      <tr key={w.workerId}>
                        <td className="td font-medium">
                          {w.name}
                          <div className="text-xs text-slate-500">{w.code}</div>
                        </td>
                        <td className="td">{w.department || "—"}</td>
                        <td className="td">{w.workedDays}</td>
                        <td className="td">{w.absent}</td>
                        <td className="td">{w.leave}</td>
                        <td className="td">{fmtMinutes(w.otMinutes)}</td>
                        {[w.gross, w.otPay, w.deductions, w.net].map((v, i) => (
                          <td className="td" key={i}>
                            {money(v)}
                          </td>
                        ))}
                        <td className="td">
                          <Badge>{w.status}</Badge>
                        </td>
                        <td className="td">
                          {w.net === null ? (
                            <button
                              className="text-red-600"
                              disabled={saving}
                              onClick={() => {
                                if (window.confirm(`Remove ${w.name} from the ${month} roster?`))
                                  void save({ action: "remove", workerId: w.workerId });
                              }}
                            >
                              Remove
                            </button>
                          ) : (
                            "Locked"
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        </>
      )}
      {id && <SupplierInvoices contractorId={id} month={month} />}
      <ProviderLogins canManage={canManage} />
      {editor && (
        <Modal open title={editing ? "Edit contractor" : "Add contractor"} onClose={() => setEditor(null)}>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              void save({
                action: editing ? "edit" : "create",
                ...Object.fromEntries(new FormData(e.currentTarget)),
              });
            }}
          >
            <Field label="Provider name">
              <input
                className="input"
                name="name"
                minLength={2}
                maxLength={150}
                required
                defaultValue={editing?.name}
              />
            </Field>
            <Field label="Contact person">
              <input
                className="input"
                name="contactPerson"
                maxLength={120}
                defaultValue={editing?.contactPerson ?? ""}
              />
            </Field>
            <Field label="Phone">
              <input
                className="input"
                name="phone"
                type="tel"
                maxLength={30}
                defaultValue={editing?.phone ?? ""}
              />
            </Field>
            <Field label="Labour licence">
              <input className="input" name="licenseNo" maxLength={80} defaultValue={editing?.licenseNo ?? ""} />
            </Field>
            {error && (
              <p role="alert" className="text-sm text-red-700">
                {error}
              </p>
            )}
            <button className="btn-primary" disabled={saving}>
              Save contractor
            </button>
          </form>
        </Modal>
      )}
    </div>
  );
}
