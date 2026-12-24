"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Plus, Trash2, Upload, UtensilsCrossed } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, StatCard } from "@/components/ui";
import { currentMonth, fmtDate, fmtMoney, todayISO } from "@/lib/utils";

interface Meal {
  id: string; code: string; name: string; locationId: string | null; location: { id: string; name: string } | null; employeeRate: number; employerSubsidy: number;
  effectiveFrom: string; effectiveTo: string | null; status: string; approvalRequestId: string | null;
}
interface MealsData {
  meals: Meal[]; locations: { id: string; name: string; code: string | null }[];
  viewer: { canManage: boolean; canRecord: boolean; canView: boolean; allPlants: boolean; sub: string; admin: boolean };
}
interface Person { id: string; employeeCode: string; firstName: string; lastName: string; location: { name: string } | null }
interface Entry { id: string; date: string; mealCode: string; mealName: string; quantity: number; rate: number; amount: number; source: string; billed: boolean; employee: Person }
interface ConsumptionData {
  month: string; entries: Entry[]; total: number;
  summary: { employee: Person | null; entries: number; meals: number; amount: number; billed: number; unbilled: number }[];
  totals: { meals: number; amount: number };
  viewer: { scope: string; canRecord: boolean; employeeId: string | null };
}
interface ImportResult { summary: { imported: number; failed: number; amount: number }; errors: { line: number; error: string }[] }

const statusTone = (status: string) => (status === "APPROVED" ? "green" : status === "PENDING" ? "amber" : status === "REJECTED" ? "red" : "slate") as "green" | "amber" | "red" | "slate";
const name = (p: Person | null) => (p ? `${p.firstName} ${p.lastName}` : "—");

type Tab = "consumption" | "rates";

export default function CanteenPage() {
  const [tab, setTab] = useState<Tab>("consumption");
  const [month, setMonth] = useState(() => currentMonth());
  const [meals, setMeals] = useState<MealsData | null>(null);
  const [usage, setUsage] = useState<ConsumptionData | null>(null);
  const [usageError, setUsageError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [dialog, setDialog] = useState<"record" | "import" | "rate" | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);

  const load = useCallback(async () => {
    try {
      setMeals(await api<MealsData>("/api/canteen/meals"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      return;
    }
    try {
      setUsage(await api<ConsumptionData>(`/api/canteen/consumption?month=${month}`));
      setUsageError(null);
    } catch (e) {
      setUsage(null);
      setUsageError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [month]);
  useEffect(() => { void load(); }, [load]);

  const viewer = meals?.viewer;
  const tabs: [Tab, string][] = [["consumption", "Consumption"], ["rates", "Meals & rates"]];
  function onTabKey(e: KeyboardEvent, index: number) {
    const last = tabs.length - 1;
    const next = e.key === "ArrowRight" ? (index === last ? 0 : index + 1) : e.key === "ArrowLeft" ? (index === 0 ? last : index - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next === null) return;
    e.preventDefault();
    setTab(tabs[next][0]);
    tabRefs.current[next]?.focus();
  }

  const done = async (text: string) => { setDialog(null); setMessage(text); await load(); };
  const approvedCodes = [...new Map((meals?.meals ?? []).filter((m) => m.status === "APPROVED").map((m) => [m.code, m.name])).entries()];

  async function removeEntry(entry: Entry) {
    if (!window.confirm(`Delete ${entry.mealName} for ${name(entry.employee)} on ${fmtDate(entry.date)}?`)) return;
    try { await del(`/api/canteen/consumption/${entry.id}`); await done("Entry deleted"); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); }
  }
  async function withdraw(meal: Meal) {
    const reason = window.prompt(`Why withdraw the ${meal.name} rate?`);
    if (!reason?.trim()) return;
    try { await patch(`/api/canteen/meals/${meal.id}`, { action: "cancel", reason }); await done("Rate proposal withdrawn"); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); }
  }

  const hr = usage ? usage.viewer.scope !== "OWN" : false;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Canteen</h1>
          <p className="text-sm text-slate-500">Meal rates per plant and the meals deducted from salary</p>
        </div>
        <div className="flex flex-wrap gap-2">
          {viewer?.canRecord && <button className="btn-secondary" onClick={() => setDialog("import")}><Upload size={15} /> Import CSV</button>}
          {viewer?.canRecord && <button className="btn-secondary" onClick={() => setDialog("record")} disabled={!approvedCodes.length}><UtensilsCrossed size={15} /> Record meal</button>}
          {viewer?.canManage && <button className="btn-primary" onClick={() => setDialog("rate")}><Plus size={15} /> Propose rate</button>}
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}

      <div role="tablist" aria-label="Canteen" className="flex flex-wrap gap-1 border-b border-slate-200">
        {tabs.map(([value, label], index) => (
          <button key={value} ref={(el) => { tabRefs.current[index] = el; }} role="tab" id={`tab-${value}`} aria-selected={tab === value} aria-controls="canteen-panel"
            tabIndex={tab === value ? 0 : -1} onKeyDown={(e) => onTabKey(e, index)} onClick={() => setTab(value)}
            className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === value ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-700"}`}>
            {label}
          </button>
        ))}
      </div>

      <div id="canteen-panel" role="tabpanel" aria-labelledby={`tab-${tab}`} className="space-y-4">
        {tab === "consumption" && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <input type="month" aria-label="Month" className="input w-44" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
            </div>
            {usageError ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{usageError}</p> : !usage ? <Spinner /> : (
              <>
                <div className="grid gap-3 sm:grid-cols-3">
                  <StatCard label="Meals" value={usage.totals.meals} />
                  <StatCard label="Amount" value={fmtMoney(usage.totals.amount)} tone="amber" />
                  <StatCard label={hr ? "Employees" : "Entries"} value={hr ? usage.summary.length : usage.total} tone="green" />
                </div>
                {hr && (
                  <Card title="Monthly summary" subtitle="Unbilled amounts are deducted in this month's payroll">
                    {usage.summary.length === 0 ? <EmptyState title="No meals recorded this month" /> : (
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[640px]">
                          <thead className="border-b border-slate-100"><tr><th className="th">Employee</th><th className="th">Meals</th><th className="th">Amount</th><th className="th">Billed</th><th className="th">Unbilled</th></tr></thead>
                          <tbody className="divide-y divide-slate-50">
                            {usage.summary.map((s) => (
                              <tr key={s.employee?.id ?? "x"}>
                                <td className="td"><p className="font-medium">{name(s.employee)}</p><p className="text-[11px] text-slate-500">{s.employee?.employeeCode} · {s.employee?.location?.name ?? "No plant"}</p></td>
                                <td className="td">{s.meals}</td><td className="td">{fmtMoney(s.amount)}</td><td className="td">{fmtMoney(s.billed)}</td><td className="td">{fmtMoney(s.unbilled)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </Card>
                )}
                <Card title={hr ? "Entries" : "My meals"} subtitle={usage.total > usage.entries.length ? `Showing the latest ${usage.entries.length} of ${usage.total}` : undefined}>
                  {usage.entries.length === 0 ? <EmptyState title="No meals recorded this month" /> : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[680px]">
                        <thead className="border-b border-slate-100"><tr><th className="th">Date</th>{hr && <th className="th">Employee</th>}<th className="th">Meal</th><th className="th">Qty</th><th className="th">Rate</th><th className="th">Amount</th><th className="th"></th></tr></thead>
                        <tbody className="divide-y divide-slate-50">
                          {usage.entries.map((e) => (
                            <tr key={e.id} className="hover:bg-slate-50/60">
                              <td className="td text-xs">{fmtDate(e.date)}</td>
                              {hr && <td className="td"><p className="font-medium">{name(e.employee)}</p><p className="text-[11px] text-slate-500">{e.employee.employeeCode}</p></td>}
                              <td className="td">{e.mealName} <span className="text-[11px] text-slate-400">{e.mealCode}</span></td>
                              <td className="td">{e.quantity}</td><td className="td">{fmtMoney(e.rate)}</td><td className="td">{fmtMoney(e.amount)}</td>
                              <td className="td text-right">
                                {e.billed ? <Badge tone="green">On payslip</Badge> : usage.viewer.canRecord && (
                                  <button className="btn-secondary !px-2 !py-1.5" aria-label={`Delete ${e.mealName} on ${e.date}`} onClick={() => void removeEntry(e)}><Trash2 size={14} /></button>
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
          </>
        )}
        {tab === "rates" && (
          <Card subtitle="A plant's own rate is used before the all-plants rate. A new approved rate ends the previous one the day before it starts.">
            {!meals ? <Spinner /> : meals.meals.length === 0 ? <EmptyState title="No meal rates yet" /> : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[720px]">
                  <thead className="border-b border-slate-100"><tr><th className="th">Meal</th><th className="th">Plant</th><th className="th">Employee pays</th><th className="th">Subsidy</th><th className="th">Effective</th><th className="th">Status</th><th className="th"></th></tr></thead>
                  <tbody className="divide-y divide-slate-50">
                    {meals.meals.map((m) => (
                      <tr key={m.id} className="hover:bg-slate-50/60">
                        <td className="td"><p className="font-medium">{m.name}</p><p className="text-[11px] text-slate-500">{m.code}</p></td>
                        <td className="td text-xs">{m.location?.name ?? "All plants"}</td>
                        <td className="td">{fmtMoney(m.employeeRate)}</td><td className="td">{fmtMoney(m.employerSubsidy)}</td>
                        <td className="td text-xs text-slate-600">{fmtDate(m.effectiveFrom)} – {m.effectiveTo ? fmtDate(m.effectiveTo) : "open"}</td>
                        <td className="td"><Badge tone={statusTone(m.status)}>{m.status}</Badge></td>
                        <td className="td text-right">
                          {m.status === "PENDING" && meals.viewer.canManage && <button className="btn-secondary !px-2.5 !py-1.5" onClick={() => void withdraw(m)}>Withdraw</button>}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}
      </div>

      {dialog === "record" && <RecordDialog codes={approvedCodes} onClose={() => setDialog(null)} onDone={() => done("Meal recorded")} />}
      {dialog === "import" && <ImportDialog onClose={() => setDialog(null)} onImported={() => void load()} />}
      {dialog === "rate" && meals && <RateDialog meals={meals} onClose={() => setDialog(null)} onDone={() => done("Rate sent for approval")} />}
    </div>
  );
}

function useSubmit(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await fn(); onDone(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }
  return { busy, run, errorView: error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null };
}

function RecordDialog({ codes, onClose, onDone }: { codes: [string, string][]; onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({ employeeId: "", date: todayISO(), mealCode: codes[0]?.[0] ?? "", quantity: "1" });
  const [options, setOptions] = useState<{ id: string; employeeCode: string; firstName: string; lastName: string }[]>([]);
  useEffect(() => { api<{ employees: typeof options }>("/api/employees?view=options&for=canteen.record").then((r) => setOptions(r.employees)).catch(() => setOptions([])); }, []);
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title="Record a meal">
      <div className="space-y-3 text-sm">
        <Field label="Employee">
          <select className="input" value={form.employeeId} onChange={(e) => setForm({ ...form, employeeId: e.target.value })}>
            <option value="">Select…</option>
            {options.map((o) => <option key={o.id} value={o.id}>{o.firstName} {o.lastName} · {o.employeeCode}</option>)}
          </select>
        </Field>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Date"><input type="date" className="input" max={todayISO()} value={form.date} onChange={(e) => setForm({ ...form, date: e.target.value })} /></Field>
          <Field label="Meal"><select className="input" value={form.mealCode} onChange={(e) => setForm({ ...form, mealCode: e.target.value })}>{codes.map(([code, label]) => <option key={code} value={code}>{label} ({code})</option>)}</select></Field>
          <Field label="Quantity"><input type="number" min={1} max={20} className="input" value={form.quantity} onChange={(e) => setForm({ ...form, quantity: e.target.value })} /></Field>
        </div>
        <p className="text-xs text-slate-500">The approved rate for the employee&apos;s plant on that date is applied.</p>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !form.employeeId || !form.date || !form.mealCode}
            onClick={() => run(() => post("/api/canteen/consumption", { employeeId: form.employeeId, date: form.date, mealCode: form.mealCode, quantity: Number(form.quantity || 1) }))}>Record</button>
        </div>
      </div>
    </Modal>
  );
}

function ImportDialog({ onClose, onImported }: { onClose: () => void; onImported: () => void }) {
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  async function upload() {
    if (!file) return;
    setBusy(true); setError(null);
    try {
      const out = await post<ImportResult>("/api/canteen/consumption/import", { csv: await file.text(), fileName: file.name });
      setResult(out);
      if (out.summary.imported) onImported();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Import failed");
    } finally { setBusy(false); }
  }
  return (
    <Modal open wide onClose={onClose} title="Import canteen consumption">
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">CSV columns: <code className="rounded bg-slate-100 px-1">employeeCode,date,mealCode,quantity</code>. Dates as YYYY-MM-DD or DD-MM-YYYY; quantity defaults to 1. Valid rows are saved; each refused row is listed below.</p>
        <input type="file" accept=".csv,text/csv" aria-label="CSV file" onChange={(e) => { setFile(e.target.files?.[0] ?? null); setResult(null); }} />
        {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        {result && (
          <div className="space-y-2">
            <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-emerald-800">{result.summary.imported} row(s) imported ({fmtMoney(result.summary.amount)}){result.summary.failed ? `, ${result.summary.failed} refused` : ""}.</p>
            {result.errors.length > 0 && (
              <div className="max-h-64 overflow-auto rounded-lg border border-slate-200">
                <table className="w-full"><thead className="border-b border-slate-100"><tr><th className="th">Line</th><th className="th">Problem</th></tr></thead>
                  <tbody className="divide-y divide-slate-50">{result.errors.map((e) => <tr key={`${e.line}-${e.error}`}><td className="td text-xs">{e.line}</td><td className="td text-xs text-red-700">{e.error}</td></tr>)}</tbody>
                </table>
              </div>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Close</button>
          <button className="btn-primary" disabled={busy || !file} onClick={() => void upload()}><Upload size={15} /> Import</button>
        </div>
      </div>
    </Modal>
  );
}

function RateDialog({ meals, onClose, onDone }: { meals: MealsData; onClose: () => void; onDone: () => void }) {
  const [form, setForm] = useState({ code: "", name: "", employeeRate: "", employerSubsidy: "0", locationId: meals.viewer.allPlants ? "" : meals.locations[0]?.id ?? "", effectiveFrom: todayISO(), effectiveTo: "" });
  const set = (key: keyof typeof form) => (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value });
  const { busy, run, errorView } = useSubmit(onDone);
  return (
    <Modal open onClose={onClose} title="Propose a meal rate">
      <div className="space-y-3 text-sm">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Meal code" hint="e.g. LUNCH; the same code at another plant or date is a new rate"><input className="input uppercase" value={form.code} onChange={set("code")} maxLength={20} /></Field>
          <Field label="Meal name"><input className="input" value={form.name} onChange={set("name")} maxLength={80} /></Field>
          <Field label="Employee pays (₹ per meal)"><input type="number" min={0} step="0.01" className="input" value={form.employeeRate} onChange={set("employeeRate")} /></Field>
          <Field label="Employer subsidy (₹ per meal)"><input type="number" min={0} step="0.01" className="input" value={form.employerSubsidy} onChange={set("employerSubsidy")} /></Field>
          <Field label="Plant">
            <select className="input" value={form.locationId} onChange={set("locationId")}>
              {meals.viewer.allPlants && <option value="">All plants</option>}
              {meals.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
            </select>
          </Field>
          <div />
          <Field label="Effective from"><input type="date" className="input" value={form.effectiveFrom} onChange={set("effectiveFrom")} /></Field>
          <Field label="Effective to (optional)"><input type="date" className="input" min={form.effectiveFrom || undefined} value={form.effectiveTo} onChange={set("effectiveTo")} /></Field>
        </div>
        <p className="text-xs text-slate-500">The rate needs approval. Once approved, the current rate for this meal and plant ends the day before.</p>
        {errorView}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" disabled={busy || !form.code.trim() || !form.name.trim() || form.employeeRate === "" || !form.effectiveFrom}
            onClick={() => run(() => post("/api/canteen/meals", {
              code: form.code, name: form.name, employeeRate: Number(form.employeeRate), employerSubsidy: Number(form.employerSubsidy || 0),
              locationId: form.locationId || null, effectiveFrom: form.effectiveFrom, effectiveTo: form.effectiveTo || null,
            }))}>Send for approval</button>
        </div>
      </div>
    </Modal>
  );
}
