"use client";

import { useCallback, useEffect, useState } from "react";
import { FileText, Plus, Users, RefreshCw, Download, CheckCircle2, XCircle, Receipt } from "lucide-react";
import { api, post, patch, del } from "@/lib/client";
import { Card, Badge, Spinner, Modal, Field, EmptyState, StatCard } from "@/components/ui";
import { fmtMoney, fmtDate, todayISO } from "@/lib/utils";
import { GST_RATES } from "@/lib/billing";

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
  isActive: boolean;
}

interface TallyStatus {
  endpoint: string;
  reachable: boolean;
  detail: string;
  version: string;
  supportedVersions: { code: string; name: string }[];
  config: { salesLedger: string; cgstLedger: string; sgstLedger: string; igstLedger: string; roundOffLedger: string; companyGstin: string | null };
  counts: { clients: number; syncableInvoices: number; pendingSync: number };
  recentLogs: { id: string; kind: string; status: string; message: string | null; voucherCount: number; createdAt: string }[];
}

interface LineDraft {
  description: string;
  hsnCode: string;
  qty: number;
  rate: number;
  gstRate: number;
}

const emptyLine: LineDraft = { description: "", hsnCode: "998514", qty: 1, rate: 0, gstRate: 18 };

type Tab = "invoices" | "clients" | "tally";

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
  const [isAdmin, setIsAdmin] = useState(false);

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
  const [clientForm, setClientForm] = useState({ code: "", name: "", type: "CUSTOMER", gstin: "", state: "", city: "", phone: "", email: "", addressLine1: "", pincode: "" });
  const [savingClient, setSavingClient] = useState(false);

  // tally sync
  const [syncFrom, setSyncFrom] = useState(() => {
    const d = new Date();
    d.setMonth(d.getMonth() - 1);
    return d.toISOString().slice(0, 10);
  });
  const [syncTo, setSyncTo] = useState(todayISO());
  const [syncing, setSyncing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [inv, cl, tl] = await Promise.all([
        api<{ invoices: InvoiceRow[] }>("/api/invoices"),
        api<{ clients: ClientRow[] }>("/api/clients"),
        api<TallyStatus>("/api/tally/status"),
      ]);
      setInvoices(inv.invoices);
      setClients(cl.clients);
      setTally(tl);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load billing data");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    load();
    api<{ user: { role: string } }>("/api/auth/me")
      .then((d) => setIsAdmin(["ADMIN", "HR"].includes(d.user.role)))
      .catch(() => setIsAdmin(false));
  }, [load]);

  const subtotal = lines.reduce((a, l) => a + l.qty * l.rate, 0);
  const taxable = Math.max(subtotal - discount, 0);
  const totalGst = lines.reduce((a, l) => a + (l.qty * l.rate * l.gstRate) / 100, 0) * (subtotal > 0 ? taxable / subtotal : 1);
  const companyStateCode = tally?.config.companyGstin ? tally.config.companyGstin.slice(0, 2) : null;
  const clientStateCode = clients.find((c) => c.id === clientId)?.gstin?.slice(0, 2) ?? null;
  const interState = Boolean(companyStateCode && clientStateCode && companyStateCode !== clientStateCode);
  const grandTotal = Math.round(taxable + totalGst);

  async function createInvoice() {
    if (!clientId) {
      setError("Select a client first");
      return;
    }
    const valid = lines.filter((l) => l.description.trim() && l.rate > 0);
    if (valid.length === 0) {
      setError("Add at least one line with a description and rate");
      return;
    }
    setCreating(true);
    setError(null);
    try {
      const res = await post<{ invoice: InvoiceRow }>("/api/invoices", {
        clientId,
        date: invDate,
        dueDate: dueDate || null,
        discount,
        notes: notes || null,
        lines: valid.map((l) => ({ description: l.description.trim(), hsnCode: l.hsnCode || null, qty: Number(l.qty), rate: Number(l.rate), gstRate: l.gstRate })),
      });
      setSuccess(`Invoice ${res.invoice.number} created (draft) — ${fmtMoney(res.invoice.total)}`);
      setShowCreate(false);
      setLines([{ ...emptyLine }]);
      setDiscount(0);
      setNotes("");
      await load();
      setTab("invoices");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not create invoice");
    }
    setCreating(false);
  }

  async function saveClient() {
    if (!clientForm.code.trim() || !clientForm.name.trim()) {
      setError("Client code and name are required");
      return;
    }
    setSavingClient(true);
    setError(null);
    try {
      await post("/api/clients", {
        code: clientForm.code.trim().toUpperCase(),
        name: clientForm.name.trim(),
        type: clientForm.type,
        gstin: clientForm.gstin?.trim().toUpperCase() || null,
        state: clientForm.state || null,
        city: clientForm.city || null,
        phone: clientForm.phone || null,
        email: clientForm.email || null,
        addressLine1: clientForm.addressLine1 || null,
        pincode: clientForm.pincode || null,
      });
      setSuccess(`Client ${clientForm.code.toUpperCase()} saved — export masters to create the ledger in Tally`);
      setShowClient(false);
      setClientForm({ code: "", name: "", type: "CUSTOMER", gstin: "", state: "", city: "", phone: "", email: "", addressLine1: "", pincode: "" });
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not save client");
    }
    setSavingClient(false);
  }

  async function updateInvoiceStatus(id: string, status: string) {
    setError(null);
    try {
      await patch(`/api/invoices/${id}`, { status });
      setSuccess(`Invoice marked ${status.replace("_", " ").toLowerCase()}`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Update failed");
    }
  }

  async function markPaid(id: string) {
    const inv = invoices.find((i) => i.id === id);
    if (!inv) return;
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

  async function checkTally() {
    setError(null);
    try {
      const st = await api<TallyStatus>("/api/tally/status");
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
      const res = await post<{ pushed: number; numbers: string[]; message: string }>("/api/tally/sync", { from: syncFrom, to: syncTo });
      setSuccess(`Pushed ${res.pushed} voucher(s) to Tally (${res.numbers.join(", ")}). Verify the import inside Tally.`);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Sync failed");
    }
    setSyncing(false);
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

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Invoices &amp; Tally</h1>
          <p className="text-sm text-slate-500">Bill clients with GST, then push sales vouchers straight into Tally.</p>
        </div>
        {isAdmin && (
          <div className="flex gap-2">
            <button onClick={() => setShowCreate(true)} className="flex items-center gap-1.5 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700">
              <Plus size={15} /> New invoice
            </button>
            <button onClick={() => setShowClient(true)} className="flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50">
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
        ).map(([key, label]) => (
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
            <StatCard label="Billed total" value={fmtMoney(invoices.filter((i) => i.status !== "CANCELLED").reduce((a, i) => a + Number(i.total), 0))} tone="brand" />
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
                            {isAdmin && inv.status === "ISSUED" && (
                              <button onClick={() => updateInvoiceStatus(inv.id, "CANCELLED")} className="rounded border border-red-200 bg-red-50 px-2 py-1 text-xs text-red-700 hover:bg-red-100">Cancel</button>
                            )}
                            {isAdmin && inv.status === "DRAFT" && (
                              <button
                                onClick={async () => {
                                  if (confirm(`Delete draft ${inv.number}?`)) {
                                    await del(`/api/invoices/${inv.id}`).catch((e) => setError(e instanceof Error ? e.message : "Delete failed"));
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

      {tab === "tally" && tally && (
        <div className="space-y-3">
          <div className="grid gap-3 md:grid-cols-2">
            <Card title="Connection">
              <div className="flex items-start gap-3">
                {tally.reachable ? <CheckCircle2 size={22} className="mt-0.5 shrink-0 text-green-600" /> : <XCircle size={22} className="mt-0.5 shrink-0 text-red-500" />}
                <div className="min-w-0">
                  <p className="text-sm font-medium text-slate-700">{tally.endpoint}</p>
                  <p className="mt-1 text-xs text-slate-500">{tally.detail}</p>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-slate-500">
                    <Badge tone="brand">{tally.version}</Badge>
                    <span>
                      Ledgers: {tally.config.salesLedger} · {tally.config.cgstLedger}/{tally.config.sgstLedger}/{tally.config.igstLedger} · {tally.config.roundOffLedger}
                    </span>
                  </div>
                  <button onClick={checkTally} className="mt-3 flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50">
                    <RefreshCw size={13} /> Re-check connection
                  </button>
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
                  <button onClick={syncToTally} disabled={syncing} className="flex w-full items-center justify-center gap-2 rounded-lg bg-brand-600 px-3 py-2 text-sm font-medium text-white hover:bg-brand-700 disabled:opacity-60">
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
                        {l.kind.replace("_", " ")} · {l.voucherCount} item(s) · {fmtDate(l.createdAt)}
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
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, qty: Number(e.target.value) } : x)))}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div className="col-span-2">
                  <input
                    type="number"
                    min={0}
                    aria-label={`Line ${i + 1} rate`}
                    value={l.rate}
                    onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, rate: Number(e.target.value) } : x)))}
                    className="w-full rounded-lg border border-slate-300 px-2 py-1.5 text-sm"
                  />
                </div>
                <div className="col-span-2 flex items-center gap-1">
                  <select value={l.gstRate} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, gstRate: Number(e.target.value) } : x)))} className="w-full rounded-lg border border-slate-300 px-1.5 py-1.5 text-sm" aria-label="GST rate">
                    {GST_RATES.map((r) => (
                      <option key={r} value={r}>
                        {r}%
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
            <button onClick={() => setLines([...lines, { ...emptyLine }])} className="text-xs font-medium text-brand-600 hover:text-brand-700">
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
      <Modal open={showClient} onClose={() => setShowClient(false)} title="Add client (Tally ledger master)" wide>
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
            <Field label="Ledger code" hint="Short, no spaces — becomes the Tally ledger name">
              <input value={clientForm.code} onChange={(e) => setClientForm({ ...clientForm, code: e.target.value })} placeholder="ACME-IND" className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm" />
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
