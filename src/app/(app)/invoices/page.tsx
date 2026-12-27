"use client";

import { useCallback, useEffect, useState } from "react";
import { FileText, Plus, Users, RefreshCw, Download, CheckCircle2, XCircle, Receipt, AlertTriangle, GraduationCap, Upload } from "lucide-react";
import { api, post, patch, del, register } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, StatCard } from "@/components/ui";
import { fmtMoney, fmtDate, todayISO, fmtInstantDate } from "@/lib/utils";
import { ALLOWED_GST_RATES, LEGACY_GST_RATES, clientStateCode as placeOfSupply } from "@/lib/billing";

interface InvoiceRow {
  id: string;
  number: string;
  date: string;
  dueDate: string | null;
  status: string;
  subtotal: string;
  discount: string;
  cgst: string;
  sgst: string;
  igst: string;
  roundOff: string;
  total: string;
  amountPaid: string;
  tallySyncedAt: string | null;
  client: { code: string; name: string; gstin: string | null; state: string | null };
}

interface ClientRow {
  id: string;
  code: string;
  name: string;
  type: string;
  gstin: string | null;
  state: string | null;
  city: string | null;
  phone: string | null;
  email: string | null;
  addressLine1?: string | null;
  pincode?: string | null;
  isActive: boolean;
}

interface TallyStatus {
  endpoint: string;
  /** false: Tally was not contacted for this answer (tab opened); `lastCheck` is the last recorded check. */
  probed: boolean;
  lastCheck: { at: string; reachable: boolean; detail: string | null } | null;
  reachable: boolean;
  detail: string;
  version: string;
  educationMode: boolean;
  tallyCompany: string | null;
  tallyCompanies: string[] | null;
  missingLedgers: string[] | null;
  pendingReconciliation: { id: string; number: string; tallySyncClaimId: string; tallySyncClaimedAt: string }[];
  supportedVersions: { code: string; name: string }[];
  config: { salesLedger: string; cgstLedger: string; sgstLedger: string; igstLedger: string; roundOffLedger: string; companyGstin: string | null };
  counts: { clients: number; syncableInvoices: number; pendingSync: number };
  recentLogs: { id: string; kind: string; status: string; message: string | null; voucherCount: number; createdAt: string }[];
}

interface LineDraft {
  description: string;
  hsnCode: string;
  /** Kept as typed ("" while the field is being cleared and retyped); read with num(). */
  qty: string;
  rate: string;
  gstRate: number;
}

const num = (value: string) => (value.trim() === "" ? 0 : Number(value) || 0);

const emptyLine: LineDraft = { description: "", hsnCode: "998514", qty: "1", rate: "", gstRate: 18 };

type Tab = "invoices" | "clients" | "tally";

const EMPTY_CLIENT = { code: "", name: "", type: "CUSTOMER", gstin: "", state: "", city: "", phone: "", email: "", addressLine1: "", pincode: "" };

function toneFor(s: string): "green" | "blue" | "red" | "amber" | "slate" {
  if (s === "PAID") return "green";
  if (s === "ISSUED") return "blue";
  if (s === "CANCELLED") return "red";
  if (s === "PARTIALLY_PAID") return "amber";
  return "slate";
}

export default function InvoicesPage() {
  const [tab, setTab] = useState<Tab>("invoices");
  const [invoices, setInvoices] = useState<InvoiceRow[]>([]);
  const [clients, setClients] = useState<ClientRow[]>([]);
  const [tally, setTally] = useState<TallyStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  // ADMIN and HR manage billing; only ADMIN may reconcile uncertain syncs.
  // Both come from the invoices API (which checks invoices.view), so the
  // page never offers what the server would refuse.
  const [isAdmin, setIsAdmin] = useState(false);
  const [isSuperAdmin, setIsSuperAdmin] = useState(false);
  const [denied, setDenied] = useState(false);
  const [pushingMasters, setPushingMasters] = useState(false);

  // invoice create modal
  const [showCreate, setShowCreate] = useState(false);
  const [clientId, setClientId] = useState("");
  const [invDate, setInvDate] = useState(todayISO());
  const [dueDate, setDueDate] = useState("");
  const [discount, setDiscount] = useState(0);
  const [notes, setNotes] = useState("");
  const [lines, setLines] = useState<LineDraft[]>([{ ...emptyLine }]);
  const [creating, setCreating] = useState(false);

  // client modal
  const [showClient, setShowClient] = useState(false);
  const [clientForm, setClientForm] = useState(EMPTY_CLIENT);
  const [editClientId, setEditClientId] = useState<string | null>(null);
  // Errors from a dialog are shown inside it; the page alert sits behind the overlay.
  const [modalError, setModalError] = useState<string | null>(null);
  const [billingDefaults, setBillingDefaults] = useState<{ companyGstin?: string; companyStateCode?: string; defaultGstRate?: number }>({});
  const [savingClient, setSavingClient] = useState(false);

  // tally sync
  const [syncFrom, setSyncFrom] = useState(() => {
    const d = new Date();
    d.setMonth(d.getMonth() - 1);
    return todayISO(d); // local calendar date; toISOString() would shift to UTC
  });
  const [syncTo, setSyncTo] = useState(todayISO());
  const [syncing, setSyncing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      // Managers may read invoices and clients but not the Tally status, so
      // a refused status call must not blank the whole page. `register` walks
      // every page so invoices beyond the first 200 stay reachable.
      // The Tally status check contacts the Tally server, so it runs only
      // when the Tally tab is opened (see loadTally), not on every page load.
      const [inv, cl, st] = await Promise.all([
        register<{ invoices: InvoiceRow[]; access?: { manage: boolean; reconcile: boolean } }, "invoices">("/api/invoices", "invoices"),
        api<{ clients: ClientRow[] }>("/api/clients"),
        api<{ billing?: { companyGstin?: string; companyStateCode?: string; defaultGstRate?: number } }>("/api/settings").catch(() => null),
      ]);
      setInvoices(inv.invoices);
      setIsAdmin(inv.access?.manage === true);
      setIsSuperAdmin(inv.access?.reconcile === true);
      setDenied(false);
      setClients(cl.clients);
      setBillingDefaults(st?.billing ?? {});
      setError(null);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Failed to load billing data";
      // invoices.view switched off for this role: say so instead of a raw error.
      if (/permission/i.test(message)) setDenied(true);
      else setError(message);
    }
    setLoading(false);
  }, []);

  // Cached status only: opening the tab never contacts Tally (checkTally does, on request).
  const loadTally = useCallback(async () => {
    setTally(await api<TallyStatus>("/api/tally/status").catch(() => null));
  }, []);
  useEffect(() => {
    if (tab === "tally" && isAdmin) void loadTally();
  }, [tab, isAdmin, loadTally]);

  useEffect(() => {
    load();
  }, [load]);

  const subtotal = lines.reduce((a, l) => a + num(l.qty) * num(l.rate), 0);
  const taxable = Math.max(subtotal - discount, 0);
  const totalGst = lines.reduce((a, l) => a + (num(l.qty) * num(l.rate) * l.gstRate) / 100, 0) * (subtotal > 0 ? taxable / subtotal : 1);
  const companyGstin = tally?.config.companyGstin || billingDefaults.companyGstin;
  const companyStateCode = billingDefaults.companyStateCode || (companyGstin ? companyGstin.slice(0, 2) : null);
  const defaultGst = billingDefaults.defaultGstRate ?? 18;
  const selectedClient = clients.find((c) => c.id === clientId);
  const clientStateCode = selectedClient ? placeOfSupply(selectedClient) : null;
  const interState = Boolean(companyStateCode && clientStateCode && companyStateCode !== clientStateCode);
  const grandTotal = Math.round(taxable + totalGst);

  async function createInvoice() {
    if (!clientId) {
      setModalError("Select a client first");
      return;
    }
    const valid = lines.filter((l) => l.description.trim() && num(l.rate) > 0);
    if (valid.length === 0) {
      setModalError("Add at least one line with a description and rate");
      return;
    }
    const noQty = valid.findIndex((l) => !(num(l.qty) > 0));
    if (noQty >= 0) {
      setModalError(`Enter a quantity of more than zero on line ${lines.indexOf(valid[noQty]) + 1}`);
      return;
    }
    if (discount > subtotal) {
      setModalError("Discount cannot be more than the subtotal");
      return;
    }
    setCreating(true);
    setModalError(null);
    try {
      const res = await post<{ invoice: InvoiceRow }>("/api/invoices", {
        clientId,
        date: invDate,
        dueDate: dueDate || null,
        discount,
        notes: notes || null,
        lines: valid.map((l) => ({ description: l.description.trim(), hsnCode: l.hsnCode || null, qty: num(l.qty), rate: num(l.rate), gstRate: l.gstRate })),
      });
      setSuccess(`Invoice ${res.invoice.number} created (draft) — ${fmtMoney(res.invoice.total)}`);
      setShowCreate(false);
      setLines([{ ...emptyLine, gstRate: defaultGst }]);
      setDiscount(0);
      setNotes("");
      await load();
      setTab("invoices");
    } catch (e) {
      setModalError(e instanceof Error ? e.message : "Could not create invoice");
    }
    setCreating(false);
  }

  function openClient(c?: ClientRow) {
    setModalError(null);
    setEditClientId(c?.id ?? null);
    setClientForm(c ? {
      code: c.code, name: c.name, type: c.type, gstin: c.gstin ?? "", state: c.state ?? "", city: c.city ?? "",
      phone: c.phone ?? "", email: c.email ?? "", addressLine1: c.addressLine1 ?? "", pincode: c.pincode ?? "",
    } : EMPTY_CLIENT);
    setShowClient(true);
  }

  function openInvoice() {
    setModalError(null);
    setClientId("");
    setLines([{ ...emptyLine, gstRate: defaultGst }]);
    setDiscount(0);
    setNotes("");
    setShowCreate(true);
  }

  async function saveClient() {
    if (!clientForm.code.trim() || !clientForm.name.trim()) {
      setModalError("Client code and name are required");
      return;
    }
    setSavingClient(true);
    setModalError(null);
    const body = {
      name: clientForm.name.trim(),
      type: clientForm.type,
      gstin: clientForm.gstin?.trim().toUpperCase() || null,
      state: clientForm.state || null,
      city: clientForm.city || null,
      phone: clientForm.phone || null,
      email: clientForm.email || null,
      addressLine1: clientForm.addressLine1 || null,
      pincode: clientForm.pincode || null,
    };
    try {
      if (editClientId) await patch(`/api/clients/${editClientId}`, body);
      else await post("/api/clients", { ...body, code: clientForm.code.trim().toUpperCase() });
      setSuccess(`Client ${clientForm.code.toUpperCase()} saved — export masters to create or update the ledger in Tally`);
      setShowClient(false);
      setClientForm(EMPTY_CLIENT);
      setEditClientId(null);
      await load();
    } catch (e) {
      setModalError(e instanceof Error ? e.message : "Could not save client");
    }
    setSavingClient(false);
  }


  async function updateInvoiceStatus(id: string, status: string) {
    let cancelReason: string | undefined;
    if (status === "CANCELLED") {
      const number = invoices.find((i) => i.id === id)?.number ?? "this invoice";
      const answer = window.prompt(`Cancel ${number}? It stays on record as cancelled. Reason (for the GST credit note):`);
      if (answer === null) return;
      cancelReason = answer.trim();
      if (cancelReason.length < 3) { setError("Give a reason for cancelling an issued invoice"); return; }
    }
    setError(null);
    try {
      await patch(`/api/invoices/${id}`, cancelReason ? { status, cancelReason } : { status });
      setSuccess(`Invoice marked ${status.replace("_", " ").toLowerCase()}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    }
  }

  async function recordPart(inv: InvoiceRow) {
    const due = Number(inv.total) - Number(inv.amountPaid);
    const raw = window.prompt(`Amount received now for ${inv.number} (₹, balance ${due.toFixed(2)}):`);
    if (raw === null) return;
    const amount = Number(raw);
    if (!(amount > 0) || amount > due + 0.001) { setError(`Enter an amount between ₹0.01 and ₹${due.toFixed(2)}`); return; }
    setError(null);
    try {
      await patch(`/api/invoices/${inv.id}`, { amountPaid: Math.round((Number(inv.amountPaid) + amount) * 100) / 100 });
      setSuccess(`₹${amount.toFixed(2)} recorded against ${inv.number}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    }
  }

  async function markPaid(id: string) {
    const inv = invoices.find((i) => i.id === id);
    if (!inv) return;
    if (!window.confirm(`Mark ${inv.number} fully paid (₹${Number(inv.total).toLocaleString("en-IN")})?`)) return;
    setError(null);
    try {
      await patch(`/api/invoices/${id}`, { amountPaid: Number(inv.total) });
      setSuccess(`Invoice ${inv.number} marked fully paid`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    }
  }

  async function removeClient(c: ClientRow) {
    if (!confirm(`Delete client ${c.code}? Invoices referencing it prevent deletion (the client is deactivated instead).`)) return;
    try {
      const res = await del<{ deactivated?: boolean }>(`/api/clients/${c.id}`);
      setSuccess(res.deactivated ? `${c.code} has invoices — marked inactive` : `${c.code} deleted`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Delete failed");
    }
  }

  /** Contacts the Tally endpoint (TCP check, open companies, ledger names): only on an explicit click or after a push. */
  async function checkTally() {
    setError(null);
    try {
      const st = await api<TallyStatus>("/api/tally/status?probe=1");
      setTally(st);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Status check failed");
    }
  }

  async function syncToTally() {
    setSyncing(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await post<{ pushed: number; numbers: string[]; message: string; educationMode?: boolean }>("/api/tally/sync", { from: syncFrom, to: syncTo });
      setSuccess(
        `Pushed ${res.pushed} voucher(s) to Tally (${res.numbers.join(", ")}).` +
          (res.educationMode ? " Educational mode: dates were posted on the 1st/2nd/31st; the real invoice date is in each narration." : "") +
          " Verify the import inside Tally.",
      );
      await Promise.all([load(), loadTally()]);
    } catch (e) {
      const message = e instanceof Error ? e.message : "Sync failed";
      await checkTally(); // refresh missing-ledger hints (clears messages)
      setError(message);
    }
    setSyncing(false);
  }

  async function pushMasters() {
    setPushingMasters(true);
    setError(null);
    setSuccess(null);
    try {
      const res = await post<{ created: number; names: string[]; message: string }>("/api/tally/masters", {});
      setSuccess(res.created ? `${res.message} (${res.names.join(", ")})` : res.message);
      await checkTally();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Masters push failed");
    }
    setPushingMasters(false);
  }

  async function reconcile(claim: TallyStatus["pendingReconciliation"][number], outcome: "IMPORTED" | "NOT_IMPORTED") {
    const question = outcome === "IMPORTED"
      ? `Confirm that ${claim.number} is present in Tally's Day Book? It will be marked as synced.`
      : `Confirm that ${claim.number} is NOT in Tally? It becomes pending again and the next push will send it.`;
    if (!window.confirm(question)) return;
    setError(null);
    try {
      await post("/api/tally/reconcile", { claimId: claim.tallySyncClaimId, invoiceIds: [claim.id], outcome });
      setSuccess(`${claim.number} reconciled as ${outcome === "IMPORTED" ? "imported" : "not imported"}.`);
      await Promise.all([load(), loadTally()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Reconciliation failed");
    }
  }

  function downloadExport(type: "masters" | "vouchers") {
    const params = new URLSearchParams({ type, version: tally?.version || "prime2.1" });
    if (type === "vouchers") {
      params.set("from", syncFrom);
      params.set("to", syncTo);
    }
    window.open(`/api/tally/export?${params.toString()}`, "_blank");
  }

  if (loading) return <Spinner label="Loading billing…" />;

  if (denied) {
    return (
      <div className="space-y-4">
        <h1 className="text-xl font-bold text-slate-800">Invoices &amp; Tally</h1>
        <Card><EmptyState title="Client invoices are not shared with your role" hint="Ask an administrator for the invoices permission if you need them." /></Card>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Invoices &amp; Tally</h1>
          <p className="text-sm text-slate-500">Bill clients with GST, then push sales vouchers straight into Tally.</p>
        </div>
        {isAdmin && (
          <div className="flex gap-2">
            <button onClick={openInvoice} className="flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700">
              <Plus size={15} /> New invoice
            </button>
            <button onClick={() => openClient()} className="flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
              <Users size={15} /> Add client
            </button>
          </div>
        )}
      </div>

      {error && (
        <div role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          {error}
        </div>
      )}
      {success && (
        <div role="status" className="rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-700">
          {success}
        </div>
      )}

      <div className="flex gap-1 overflow-x-auto rounded-lg bg-slate-100 p-1" role="tablist" aria-label="Billing sections">
        {(
          [
            ["invoices", "Invoices"],
            ["clients", "Clients"],
            ["tally", "Tally sync"],
          ] as const
        ).filter(([key]) => key !== "tally" || isAdmin).map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            onClick={() => setTab(key as Tab)}
            className={`flex items-center gap-1.5 whitespace-nowrap rounded-md px-3 py-1.5 text-sm font-medium transition ${tab === key ? "bg-white text-brand-700 shadow" : "text-slate-500 hover:text-slate-700"}`}
          >
            <Receipt size={13} /> {label}
          </button>
        ))}
      </div>

      {tab === "invoices" && (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <StatCard label="Invoices" value={invoices.length} />
            <StatCard label="Billed total" value={fmtMoney(invoices.filter((i) => !["CANCELLED", "DRAFT"].includes(i.status)).reduce((a, i) => a + Number(i.total), 0))} tone="brand" hint="issued invoices, drafts excluded" />
            <StatCard label="Collected" value={fmtMoney(invoices.reduce((a, i) => a + Number(i.amountPaid), 0))} tone="green" />
            <StatCard label="Pending sync" value={tally?.counts.pendingSync ?? 0} tone={tally && tally.counts.pendingSync > 0 ? "amber" : "brand"} hint="issued, not yet pushed" />
          </div>
          {invoices.length === 0 ? (
            <Card>
              <EmptyState title="No invoices yet" hint="Create your first invoice, or export masters to set up ledgers in Tally." />
            </Card>
          ) : (
            <Card title="Invoices">
              <div className="overflow-x-auto">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b text-left text-xs uppercase tracking-wide text-slate-400">
                      <th className="pb-2 pr-3">Number</th>
                      <th className="pb-2 pr-3">Client</th>
                      <th className="pb-2 pr-3">Date</th>
                      <th className="pb-2 pr-3 text-right">Total</th>
                      <th className="pb-2 pr-3">Status</th>
                      <th className="pb-2 pr-3">Tally</th>
                      <th className="pb-2">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoices.map((inv) => (
                      <tr key={inv.id} className="border-b border-slate-100 last:border-0">
                        <td className="py-2 pr-3 font-medium text-slate-700">{inv.number}</td>
                        <td className="py-2 pr-3">
                          {inv.client.name}
                          <span className="block text-xs text-slate-400">{inv.client.code}</span>
                        </td>
                        <td className="py-2 pr-3 text-slate-500">{fmtDate(inv.date)}</td>
                        <td className="py-2 pr-3 text-right font-medium">{fmtMoney(inv.total)}</td>
                        <td className="py-2 pr-3">
                          <Badge tone={toneFor(inv.status)}>{inv.status.replace("_", " ")}</Badge>
                        </td>
                        <td className="py-2 pr-3">{inv.tallySyncedAt ? <Badge tone="green">synced</Badge> : <Badge>—</Badge>}</td>
                        <td className="py-2">
                          <div className="flex flex-wrap gap-1.5">
                            <a href={`/api/invoices/${inv.id}/pdf`} target="_blank" rel="noreferrer" className="flex items-center gap-1 rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">
                              <FileText size={12} /> PDF
                            </a>
                            {isAdmin && inv.status === "DRAFT" && (
                              <button onClick={() => updateInvoiceStatus(inv.id, "ISSUED")} className="rounded border border-blue-200 bg-blue-50 px-2 py-1 text-xs text-blue-700 hover:bg-blue-100">Issue</button>
                            )}
                            {isAdmin && ["ISSUED", "PARTIALLY_PAID"].includes(inv.status) && (
                              <button onClick={() => markPaid(inv.id)} className="rounded border border-green-200 bg-green-50 px-2 py-1 text-xs text-green-700 hover:bg-green-100">Mark paid</button>
                            )}
                            {isAdmin && ["ISSUED", "PARTIALLY_PAID"].includes(inv.status) && (
                              <button onClick={() => recordPart(inv)} className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">Part payment</button>
                            )}
                            {isAdmin && inv.status === "ISSUED" && (
                              <button onClick={() => updateInvoiceStatus(inv.id, "CANCELLED")} className="rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700 hover:bg-red-100">Cancel</button>
                            )}
                            {isAdmin && inv.status === "DRAFT" && (
                              <button
                                onClick={async () => {
                                  if (confirm(`Delete draft ${inv.number}?`)) {
                                    setError(null);
                                    setSuccess(null);
                                    try {
                                      await del(`/api/invoices/${inv.id}`);
                                      setSuccess(`Draft ${inv.number} deleted`);
                                    } catch (e) {
                                      setError(e instanceof Error ? e.message : "Delete failed");
                                    }
                                    await load();
                                  }
                                }}
                                className="rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50"
                              >
                                Delete
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </Card>
          )}
        </div>
      )}

      {tab === "clients" && (
        <Card title="Clients (Tally ledger masters)" subtitle="Each active client exports as a Sundry Debtors/Creditors ledger.">
          {clients.length === 0 ? (
            <EmptyState title="No clients yet" hint="Add a client with a short ledger code, then export masters to Tally." />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs uppercase tracking-wide text-slate-400">
                    <th className="pb-2 pr-3">Code</th>
                    <th className="pb-2 pr-3">Name</th>
                    <th className="pb-2 pr-3">Type</th>
                    <th className="pb-2 pr-3">GSTIN</th>
                    <th className="pb-2 pr-3">State</th>
                    <th className="pb-2">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {clients.map((c) => (
                    <tr key={c.id} className="border-b border-slate-100 last:border-0">
                      <td className="py-2 pr-3 font-mono text-xs font-medium text-slate-700">{c.code}</td>
                      <td className="py-2 pr-3">
                        {c.name}
                        {!c.isActive && <Badge tone="red">inactive</Badge>}
                      </td>
                      <td className="py-2 pr-3">
                        <Badge tone={c.type === "CUSTOMER" ? "brand" : "slate"}>{c.type}</Badge>
                      </td>
                      <td className="py-2 pr-3 font-mono text-xs">{c.gstin || "—"}</td>
                      <td className="py-2 pr-3 text-slate-500">{c.state || "—"}</td>
                      <td className="py-2">
                        {isAdmin && (
                          <button onClick={() => openClient(c)} className="mr-1.5 rounded border border-slate-200 px-2 py-1 text-xs text-slate-600 hover:bg-slate-50">
                            Edit
                          </button>
                        )}
                        {isAdmin && (
                          <button onClick={() => removeClient(c)} className="rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700 hover:bg-red-100">
                            Delete
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}

      {tab === "tally" && isAdmin && !tally && <Card title="Tally sync"><Spinner /></Card>}
      {tab === "tally" && tally && (
        <div className="space-y-3">
          <div className="grid gap-3 md:grid-cols-2">
            <Card title="Connection">
              <div className="flex items-start gap-3">
                {!tally.probed ? <AlertTriangle size={22} className="mt-0.5 shrink-0 text-slate-400" /> : tally.reachable ? <CheckCircle2 size={22} className="mt-0.5 shrink-0 text-green-600" /> : <XCircle size={22} className="mt-0.5 shrink-0 text-red-500" />}
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-700">{tally.endpoint}</p>
                  <p className="mt-1 text-xs text-slate-500">{tally.detail}</p>
                  {!tally.probed && tally.lastCheck && <p className="mt-1 text-xs text-slate-400">Last checked {fmtInstantDate(tally.lastCheck.at)}{tally.lastCheck.detail ? ` · ${tally.lastCheck.detail}` : ""}</p>}
                  {tally.reachable && tally.tallyCompanies && (
                    <p className="mt-1 text-xs text-slate-600">
                      Open in Tally: <b>{tally.tallyCompanies.length ? tally.tallyCompanies.join(", ") : "no company loaded"}</b>
                      {tally.tallyCompany ? <> · target: <b>{tally.tallyCompany}</b></> : null}
                    </p>
                  )}
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <Badge tone="brand">{tally.version}</Badge>
                    {tally.educationMode && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 font-medium text-amber-700 ring-1 ring-amber-200">
                        <GraduationCap size={12} /> Educational mode · dates 1 / 2 / 31
                      </span>
                    )}
                    <span>
                      Ledgers: {tally.config.salesLedger} · {tally.config.cgstLedger}/{tally.config.sgstLedger}/{tally.config.igstLedger} · {tally.config.roundOffLedger}
                    </span>
                  </div>
                  {tally.reachable && tally.missingLedgers && tally.missingLedgers.length > 0 && (
                    <div className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                      <p className="flex items-center gap-1.5 font-semibold"><AlertTriangle size={13} /> {tally.missingLedgers.length} ledger(s) missing in Tally</p>
                      <p className="mt-0.5">{tally.missingLedgers.join(", ")}</p>
                      <p className="mt-0.5 text-amber-700">Vouchers cannot be imported until these exist. “Push masters” creates only the missing ones.</p>
                    </div>
                  )}
                  {tally.reachable && tally.missingLedgers && tally.missingLedgers.length === 0 && (
                    <p className="mt-2 flex items-center gap-1.5 text-xs text-green-700"><CheckCircle2 size={13} /> All party, sales and GST ledgers exist in Tally</p>
                  )}
                  <div className="mt-3 flex flex-wrap gap-2">
                    <button onClick={checkTally} className="flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
                      <RefreshCw size={13} /> {tally.probed ? "Re-check connection" : "Check connection"}
                    </button>
                    {isAdmin && tally.reachable && (
                      <button onClick={pushMasters} disabled={pushingMasters} className="flex items-center gap-1.5 rounded-lg border border-brand-300 bg-brand-50 px-3 py-1.5 text-xs font-medium text-brand-700 hover:bg-brand-100 disabled:opacity-60">
                        <Upload size={13} className={pushingMasters ? "animate-pulse" : ""} /> {pushingMasters ? "Pushing masters…" : "Push masters"}
                      </button>
                    )}
                  </div>
                </div>
              </div>
              <p className="mt-3 rounded-md bg-slate-50 px-3 py-2 text-[11px] leading-relaxed text-slate-500">
                Tally Prime must run with its XML/HTTP server enabled (Gateway → Import Data also works with the downloaded XML).
                Sync targets only private LAN addresses for safety. HTTP success alone is not proof of import — check Tally&apos;s import log.
                Pushing the same vouchers twice creates duplicates; synced invoices are stamped and skipped on later runs.
              </p>
            </Card>
            <Card title="Export / sync">
              <div className="space-y-3">
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <Field label="From">
                    <input type="date" value={syncFrom} onChange={(e) => setSyncFrom(e.target.value)} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
                  </Field>
                  <Field label="To">
                    <input type="date" value={syncTo} onChange={(e) => setSyncTo(e.target.value)} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
                  </Field>
                </div>
                {isAdmin ? (
                  <button onClick={syncToTally} disabled={syncing || tally.counts.pendingSync === 0} className="flex w-full items-center justify-center gap-2 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60">
                    <RefreshCw size={15} className={syncing ? "animate-spin" : ""} /> {syncing ? "Pushing…" : `Push ${tally.counts.pendingSync} pending voucher(s)`}
                  </button>
                ) : (
                  <p className="text-xs text-slate-500">Ask an admin or HR to run the sync.</p>
                )}
                <div className="flex gap-2">
                  <button onClick={() => downloadExport("masters")} className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">
                    <Download size={13} /> Masters XML
                  </button>
                  <button onClick={() => downloadExport("vouchers")} className="flex flex-1 items-center justify-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-50">
                    <Download size={13} /> Vouchers XML
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">Import the XML files from Tally: Gateway → Import Data → Vouchers / Masters.</p>
              </div>
            </Card>
          </div>
          {isSuperAdmin && tally.pendingReconciliation.length > 0 && (
            <Card title="Needs reconciliation" subtitle="Tally's reply was unclear (timeout or partial import). Check the Day Book in Tally, then record what you found.">
              <ul className="divide-y divide-slate-100 text-sm">
                {tally.pendingReconciliation.map((c) => (
                  <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2">
                    <span className="text-slate-700"><b>{c.number}</b> <span className="text-xs text-slate-500">claimed {fmtInstantDate(c.tallySyncClaimedAt)}</span></span>
                    <span className="flex gap-2">
                      <button onClick={() => reconcile(c, "IMPORTED")} className="rounded-md border border-green-300 bg-green-50 px-2 py-1 text-xs font-medium text-green-700 hover:bg-green-100">Found in Tally</button>
                      <button onClick={() => reconcile(c, "NOT_IMPORTED")} className="rounded-md border border-slate-300 px-2 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50">Not in Tally</button>
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          <Card title="Recent Tally activity">
            {tally.recentLogs.length === 0 ? (
              <EmptyState title="No sync activity yet" />
            ) : (
              <ul className="space-y-2 text-sm">
                {tally.recentLogs.map((l) => (
                  <li key={l.id} className="flex items-start gap-2 border-b border-slate-100 pb-2 last:border-0">
                    {l.status === "SUCCESS" ? <CheckCircle2 size={15} className="mt-0.5 shrink-0 text-green-600" /> : <XCircle size={15} className="mt-0.5 shrink-0 text-red-500" />}
                    <div>
                      <p className="text-slate-700">
                        {l.kind.replace(/_/g, " ")} · {l.voucherCount} item(s) · {fmtInstantDate(l.createdAt)}
                      </p>
                      {l.message && <p className="text-xs text-slate-500">{l.message}</p>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </div>
      )}

      {/* Create invoice modal */}
      <Modal open={showCreate} onClose={() => setShowCreate(false)} title="New invoice" wide>
        <div className="space-y-3">
          {modalError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{modalError}</p>}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
            <Field label="Client">
              <select value={clientId} onChange={(e) => setClientId(e.target.value)} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm">
                <option value="">Select…</option>
                {clients
                  .filter((c) => c.isActive && c.type === "CUSTOMER")
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name} ({c.code})
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="Invoice date">
              <input type="date" value={invDate} onChange={(e) => setInvDate(e.target.value)} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="Due date">
              <input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="Discount (₹)">
              <input type="number" min={0} value={discount} onChange={(e) => setDiscount(Number(e.target.value))} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
          </div>
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-wide text-slate-400">Line items</p>
            <div className="grid grid-cols-12 gap-2 text-[11px] font-medium text-slate-500" aria-hidden>
              <span className="col-span-5">Description</span>
              <span className="col-span-2">HSN / SAC</span>
              <span className="col-span-1">Qty</span>
              <span className="col-span-2">Rate (₹)</span>
              <span className="col-span-2">GST</span>
            </div>
            {lines.map((l, i) => (
              <div key={i} className="grid grid-cols-12 items-end gap-2">
                <div className="col-span-5">
                  <input
                    placeholder="e.g. Manpower supply — Dec"
                    aria-label={`Line ${i + 1} description`}
                    value={l.description}
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div className="col-span-2">
                  <input
                    aria-label={`Line ${i + 1} HSN/SAC`}
                    value={l.hsnCode}
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, hsnCode: e.target.value } : x)))}
                    className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm"
                  />
                </div>
                <div className="col-span-1">
                  <input
                    type="number"
                    min={0}
                    step="0.5"
                    aria-label={`Line ${i + 1} quantity`}
                    value={l.qty}
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div className="col-span-2">
                  <input
                    type="number"
                    min={0}
                    aria-label={`Line ${i + 1} rate`}
                    value={l.rate}
                    placeholder="0"
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, rate: e.target.value } : x)))}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div className="col-span-2 flex items-center gap-1">
                  <select value={l.gstRate} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, gstRate: Number(e.target.value) } : x)))} className="w-full rounded-lg border border-slate-300 px-1.5 py-1.5 text-sm" aria-label="GST rate">
                    {ALLOWED_GST_RATES.map((r) => (
                      <option key={r} value={r}>
                        {r}%{(LEGACY_GST_RATES as readonly number[]).includes(r) ? " (old slab)" : ""}
                      </option>
                    ))}
                  </select>
                  {lines.length > 1 && (
                    <button onClick={() => setLines(lines.filter((_, j) => j !== i))} className="rounded px-1 text-slate-400 hover:text-red-500" aria-label="Remove line">
                      ×
                    </button>
                  )}
                </div>
              </div>
            ))}
            <button onClick={() => setLines([...lines, { ...emptyLine, gstRate: defaultGst }])} className="text-xs font-medium text-brand-600 hover:text-brand-700">
              + Add line
            </button>
          </div>
          <Field label="Notes">
            <input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder="Shown on the PDF and as the Tally narration" className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
          </Field>
          <div className="rounded-lg bg-slate-50 p-3 text-sm">
            <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-slate-600 sm:grid-cols-3">
              <span>
                Subtotal: <strong>{fmtMoney(subtotal)}</strong>
              </span>
              <span>
                Taxable: <strong>{fmtMoney(taxable)}</strong>
              </span>
              <span>
                {interState ? "IGST" : "CGST+SGST"}: <strong>{fmtMoney(totalGst)}</strong>
              </span>
              <span className="text-brand-700">
                Grand total: <strong>{fmtMoney(grandTotal)}</strong>
              </span>
              <span className="col-span-2 text-xs text-slate-400">Totals are computed server-side; round-off is added there.</span>
            </div>
          </div>
          <div className="flex justify-end gap-2">
            <button onClick={() => setShowCreate(false)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50">
              Cancel
            </button>
            <button onClick={createInvoice} disabled={creating} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60">
              {creating ? "Creating…" : "Create draft invoice"}
            </button>
          </div>
        </div>
      </Modal>

      {/* Add client modal */}
      <Modal open={showClient} onClose={() => setShowClient(false)} title={editClientId ? "Edit client (Tally ledger master)" : "Add client (Tally ledger master)"} wide>
        <div className="space-y-3">
          {modalError && <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{modalError}</p>}
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            <Field label="Ledger code" hint="Short, no spaces — becomes the Tally ledger name">
              <input value={clientForm.code} readOnly={!!editClientId} onChange={(e) => setClientForm({ ...clientForm, code: e.target.value })} placeholder="ACME-IND" className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="Name">
              <input value={clientForm.name} onChange={(e) => setClientForm({ ...clientForm, name: e.target.value })} placeholder="Acme Industries Pvt Ltd" className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="Type">
              <select value={clientForm.type} onChange={(e) => setClientForm({ ...clientForm, type: e.target.value })} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm">
                <option value="CUSTOMER">Customer (Sundry Debtors)</option>
                <option value="VENDOR">Vendor (Sundry Creditors)</option>
              </select>
            </Field>
            <Field label="GSTIN" hint="15 chars — decides CGST+SGST vs IGST">
              <input value={clientForm.gstin} onChange={(e) => setClientForm({ ...clientForm, gstin: e.target.value.toUpperCase() })} placeholder="27ABCDE1234F1Z5" className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="State">
              <input value={clientForm.state} onChange={(e) => setClientForm({ ...clientForm, state: e.target.value })} placeholder="Maharashtra" className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="City">
              <input value={clientForm.city} onChange={(e) => setClientForm({ ...clientForm, city: e.target.value })} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="Phone">
              <input value={clientForm.phone} onChange={(e) => setClientForm({ ...clientForm, phone: e.target.value })} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="Email">
              <input type="email" value={clientForm.email} onChange={(e) => setClientForm({ ...clientForm, email: e.target.value })} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
            <Field label="Pincode">
              <input value={clientForm.pincode} onChange={(e) => setClientForm({ ...clientForm, pincode: e.target.value })} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
            </Field>
          </div>
          <Field label="Address">
            <input value={clientForm.addressLine1} onChange={(e) => setClientForm({ ...clientForm, addressLine1: e.target.value })} className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
          </Field>
          <div className="flex justify-end gap-2">
            <button onClick={() => setShowClient(false)} className="rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-600 hover:bg-slate-50">
              Cancel
            </button>
            <button onClick={saveClient} disabled={savingClient} className="rounded-lg bg-brand-600 px-4 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60">
              {savingClient ? "Saving…" : "Save client"}
            </button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
