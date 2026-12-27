"use client";

import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowLeft, ArrowUp, Download, Play, Plus, Save, Trash2, X } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate, fmtInstantDate, fmtMoney, fmtTime } from "@/lib/utils";

type ColumnType = "string" | "number" | "date" | "money" | "boolean";
type FilterType = "string" | "enum" | "number" | "date" | "boolean";
type FilterOp = "eq" | "in" | "gte" | "lte" | "contains" | "between";
type Value = string | number | boolean | null;

interface DatasetInfo {
  key: string;
  label: string;
  description: string;
  period: { kind: "range" | "month"; required: boolean; label: string; maxDays?: number } | null;
  columns: { key: string; label: string; type: ColumnType; sensitive: boolean; groupable: boolean }[];
  filters: { key: string; label: string; type: FilterType; ops: FilterOp[]; options?: string[] }[];
  defaultColumns: string[];
  /** Roles allowed to use this dataset's pay fields. */
  payRoles?: string[];
}
interface BuilderMeta { datasets: DatasetInfo[]; rowCap: number; presets: string[] }
type Period = { kind: "dates"; from: string; to: string } | { kind: "relative"; preset: string } | { kind: "month"; month: string };
interface FilterRow { field: string; op: FilterOp; value: unknown }
interface Aggregate { fn: "count" | "sum" | "avg"; column?: string }
interface Config {
  dataset: string;
  columns: string[];
  filters: FilterRow[];
  period?: Period;
  groupBy?: { fields: string[]; aggregates: Aggregate[] };
  sort?: { column: string; dir: "asc" | "desc" };
}
interface Result { columns: { key: string; label: string; type: ColumnType }[]; rows: Record<string, Value>[]; rowCount: number; truncated: boolean; cap: number; period: { from: string; to: string } | null }
interface Saved {
  id: string; name: string; dataset: string; datasetLabel: string; config: Omit<Config, "dataset">; sharedRoles: string[];
  frequency: "NONE" | "DAILY" | "WEEKLY" | "MONTHLY"; scheduleDay: number | null; recipientIds?: string[]; lastRunAt: string | null; mine: boolean; canEdit: boolean;
}
interface Snapshot { id: string; rowCount: number; generatedAt: string; expiresAt: string; expired: boolean }
interface Person { id: string; name: string; email: string; role: string; employeeCode: string | null }

const PREVIEW_ROWS = 200;
const OP_LABELS: Record<FilterOp, string> = { eq: "is", in: "is one of", gte: "at least / from", lte: "at most / until", contains: "contains", between: "between" };
const PRESET_LABELS: Record<string, string> = { today: "Today", yesterday: "Yesterday", last7: "Last 7 days", last30: "Last 30 days", thisMonth: "This month", lastMonth: "Last month" };
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ROLES = ["ADMIN", "HR", "MANAGER", "EMPLOYEE"];

function emptyConfig(ds: DatasetInfo): Config {
  return {
    dataset: ds.key, columns: [...ds.defaultColumns], filters: [],
    period: ds.period?.kind === "month" ? { kind: "month", month: "previous" } : ds.period?.required ? { kind: "relative", preset: "last7" } : undefined,
  };
}

async function downloadPost(url: string, body: unknown, fallbackName: string) {
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: "Export failed" }));
    throw new Error(data.error || "Export failed");
  }
  saveBlob(await res.blob(), fileNameOf(res) ?? fallbackName);
  return res.headers.get("X-Report-Truncated") === "1";
}

async function downloadGet(url: string, fallbackName: string) {
  const res = await fetch(url);
  if (!res.ok) {
    const data = await res.json().catch(() => ({ error: "Download failed" }));
    throw new Error(data.error || "Download failed");
  }
  saveBlob(await res.blob(), fileNameOf(res) ?? fallbackName);
}

function fileNameOf(res: Response) {
  return /filename="([^"]+)"/.exec(res.headers.get("Content-Disposition") ?? "")?.[1] ?? null;
}

function saveBlob(blob: Blob, name: string) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

const fmtStamp = (iso: string) => `${fmtInstantDate(iso)} ${fmtTime(iso)}`;

function show(v: Value, type: ColumnType) {
  if (v == null || v === "") return "—";
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (type === "money" && typeof v === "number") return fmtMoney(v);
  if (type === "date" && typeof v === "string") return fmtDate(v);
  return String(v);
}

function scheduleText(r: Pick<Saved, "frequency" | "scheduleDay">) {
  if (r.frequency === "DAILY") return "Daily";
  if (r.frequency === "WEEKLY") return `Weekly, ${WEEKDAYS[r.scheduleDay ?? 0]}`;
  if (r.frequency === "MONTHLY") return `Monthly, day ${r.scheduleDay}`;
  return null;
}

export default function ReportBuilderPage() {
  const [meta, setMeta] = useState<BuilderMeta | null>(null);
  const [canBuild, setCanBuild] = useState(true);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [loading, setLoading] = useState(true);
  const [config, setConfig] = useState<Config | null>(null);
  const [editing, setEditing] = useState<Saved | null>(null);
  const [result, setResult] = useState<Result | null>(null);
  const [resultTitle, setResultTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [snapFor, setSnapFor] = useState<Saved | null>(null);
  const [highlight, setHighlight] = useState<string | null>(null);

  const loadSaved = useCallback(async () => {
    const data = await api<{ reports: Saved[]; canBuild: boolean }>("/api/reports/saved");
    setSaved(data.reports);
    return data;
  }, []);

  useEffect(() => {
    (async () => {
      try {
        const savedData = await loadSaved().catch((e: Error) => { setError(e.message); return null; });
        const reports = savedData?.reports ?? [];
        // Without reports.build (managers by default) the page only lists saved
        // reports: skip the builder request, which would just answer 403.
        const builder = savedData && !savedData.canBuild ? null : await api<BuilderMeta>("/api/reports/builder").catch(() => null);
        setCanBuild(!!builder);
        if (builder) {
          setMeta(builder);
          if (builder.datasets[0]) setConfig(emptyConfig(builder.datasets[0]));
        }
        // Notification links: /reports/builder?report=<id>&snapshot=<id>
        const params = new URLSearchParams(window.location.search);
        const target = reports.find((r) => r.id === params.get("report"));
        if (target) { setSnapFor(target); setHighlight(params.get("snapshot")); }
      } finally {
        setLoading(false);
      }
    })();
  }, [loadSaved]);

  const ds = useMemo(() => meta?.datasets.find((d) => d.key === config?.dataset) ?? null, [meta, config?.dataset]);

  const update = (change: Partial<Config>) => setConfig((c) => (c ? { ...c, ...change } : c));

  const requestBody = (c: Config) => ({ config: { ...c, ...(c.groupBy ? { columns: [] } : {}) } });

  async function preview() {
    if (!config) return;
    setBusy(true); setError(null);
    try {
      const data = await post<Result>("/api/reports/builder", { ...requestBody(config), limit: PREVIEW_ROWS });
      setResult(data); setResultTitle(editing ? editing.name : `${ds?.label ?? "Report"} preview`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Preview failed");
    }
    setBusy(false);
  }

  async function exportCsv() {
    if (!config) return;
    setBusy(true); setError(null);
    try {
      const truncated = await downloadPost("/api/reports/builder?format=csv", requestBody(config), `${config.dataset}.csv`);
      if (truncated) toast.info(`The export stopped at ${meta?.rowCap ?? 10000} rows; narrow the filters for the rest`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed");
    }
    setBusy(false);
  }

  async function runSaved(r: Saved) {
    setBusy(true); setError(null);
    try {
      const data = await post<Result>(`/api/reports/saved/${r.id}`, { limit: PREVIEW_ROWS });
      setResult(data); setResultTitle(r.name);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Run failed");
    }
    setBusy(false);
  }

  async function exportSaved(r: Saved) {
    setBusy(true); setError(null);
    try {
      const truncated = await downloadPost(`/api/reports/saved/${r.id}?format=csv`, {}, `${r.name}.csv`);
      if (truncated) toast.info(`The export stopped at ${meta?.rowCap ?? 10000} rows`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Export failed");
    }
    setBusy(false);
  }

  function editSaved(r: Saved) {
    if (!meta?.datasets.some((d) => d.key === r.dataset)) { toast.error("You cannot open this dataset in the builder"); return; }
    setEditing(r);
    setConfig({ ...(r.config as Config), dataset: r.dataset, columns: r.config.columns ?? [], filters: r.config.filters ?? [] });
    setResult(null);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function removeSaved(r: Saved) {
    if (!confirm(`Delete the saved report "${r.name}"? Its snapshots are deleted too.`)) return;
    try {
      await del(`/api/reports/saved/${r.id}`);
      if (editing?.id === r.id) setEditing(null);
      await loadSaved();
      toast.success("Report deleted");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Delete failed");
    }
  }

  if (loading) return <Spinner />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <Link href="/reports" className="mb-1 inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-700"><ArrowLeft size={12} /> Reports</Link>
          <h1 className="text-xl font-bold text-slate-800">{canBuild ? "Report builder" : "Saved reports"}</h1>
          <p className="text-sm text-slate-500">{canBuild ? "Pick a dataset, columns and filters. Reports only ever show data you are allowed to see." : "Reports shared with you. Each run shows only data you are allowed to see."}</p>
        </div>
        {canBuild && config && (
          <div className="flex flex-wrap gap-2">
            <button className="btn-secondary" onClick={preview} disabled={busy}><Play size={15} /> Preview</button>
            <button className="btn-secondary" onClick={exportCsv} disabled={busy}><Download size={15} /> Export CSV</button>
            <button className="btn-primary" onClick={() => setSaveOpen(true)} disabled={busy}><Save size={15} /> {editing ? "Save changes" : "Save"}</button>
          </div>
        )}
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      {canBuild && meta && config && ds ? (
        <Card
          title={editing ? `Editing: ${editing.name}` : "New report"}
          action={editing ? <button className="btn-secondary !px-3 !py-1.5" onClick={() => { setEditing(null); setConfig(emptyConfig(ds)); }}><X size={13} /> Stop editing</button> : undefined}
        >
          <BuilderForm meta={meta} ds={ds} config={config} update={update} onDataset={(next) => { setConfig(emptyConfig(next)); setResult(null); }} />
        </Card>
      ) : canBuild ? (
        <Card><EmptyState title="No datasets available" hint="Your role has no access to any report data" /></Card>
      ) : null}

      {busy && !result && <Spinner />}
      {result && <ResultTable title={resultTitle} result={result} onClose={() => setResult(null)} />}

      <Card title="Saved reports" subtitle="Yours and those shared with your role. A shared report runs with your own permissions.">
        {saved.length === 0 ? (
          <EmptyState title="No saved reports yet" />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[720px]">
              <thead className="border-b border-slate-100">
                <tr><th className="th">Name</th><th className="th">Dataset</th><th className="th">Shared with</th><th className="th">Schedule</th><th className="th">Last run</th><th className="th" /></tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {saved.map((r) => (
                  <tr key={r.id} className="hover:bg-slate-50/60">
                    <td className="td font-medium text-slate-800">{r.name} {!r.mine && <Badge>shared</Badge>}</td>
                    <td className="td">{r.datasetLabel}</td>
                    <td className="td">{r.sharedRoles.length ? r.sharedRoles.join(", ") : "—"}</td>
                    <td className="td">{scheduleText(r) ?? "—"}</td>
                    <td className="td">{r.lastRunAt ? fmtStamp(r.lastRunAt) : "—"}</td>
                    <td className="td">
                      <div className="flex flex-wrap justify-end gap-1">
                        <button className="btn-secondary !px-2.5 !py-1" onClick={() => runSaved(r)} disabled={busy}><Play size={13} /> Run</button>
                        <button className="btn-secondary !px-2.5 !py-1" onClick={() => exportSaved(r)} disabled={busy}><Download size={13} /> CSV</button>
                        <button className="btn-secondary !px-2.5 !py-1" onClick={() => { setSnapFor(r); setHighlight(null); }}>Snapshots</button>
                        {r.canEdit && canBuild && <button className="btn-secondary !px-2.5 !py-1" onClick={() => editSaved(r)}>Edit</button>}
                        {r.canEdit && canBuild && <button className="btn-danger !px-2.5 !py-1" onClick={() => removeSaved(r)} aria-label="Delete"><Trash2 size={13} /></button>}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {saveOpen && config && (
        <SaveModal
          config={config} editing={editing} dataset={ds}
          onClose={() => setSaveOpen(false)}
          onSaved={async (report, warnings) => {
            setSaveOpen(false);
            setEditing(report);
            await loadSaved();
            toast.success("Report saved");
            for (const w of warnings) toast.info(w);
          }}
          requestBody={requestBody}
        />
      )}
      {snapFor && <SnapshotsModal report={snapFor} highlight={highlight} onClose={() => setSnapFor(null)} />}
    </div>
  );
}

function BuilderForm({ meta, ds, config, update, onDataset }: {
  meta: BuilderMeta; ds: DatasetInfo; config: Config; update: (c: Partial<Config>) => void; onDataset: (d: DatasetInfo) => void;
}) {
  const label = (key: string) => ds.columns.find((c) => c.key === key)?.label ?? key;
  const numeric = ds.columns.filter((c) => c.type === "number" || c.type === "money");
  const outputKeys = config.groupBy
    ? [...config.groupBy.fields, ...config.groupBy.aggregates.map((a) => (a.fn === "count" ? "count" : `${a.fn}_${a.column}`))]
    : config.columns;

  const move = (i: number, by: number) => {
    const next = [...config.columns];
    const [item] = next.splice(i, 1);
    next.splice(i + by, 0, item);
    update({ columns: next });
  };
  const toggleColumn = (key: string) =>
    update({ columns: config.columns.includes(key) ? config.columns.filter((k) => k !== key) : [...config.columns, key] });
  const setFilter = (i: number, change: Partial<FilterRow>) => update({ filters: config.filters.map((f, j) => (j === i ? { ...f, ...change } : f)) });
  const addFilter = () => {
    const f = ds.filters[0];
    if (f) update({ filters: [...config.filters, { field: f.key, op: f.ops[0], value: defaultValue(f.type, f.ops[0], f.options) }] });
  };

  return (
    <div className="space-y-5">
      <div className="grid gap-4 md:grid-cols-3">
        <Field label="Dataset" hint={ds.description}>
          <select className="input" value={ds.key} onChange={(e) => { const next = meta.datasets.find((d) => d.key === e.target.value); if (next) onDataset(next); }}>
            {meta.datasets.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
          </select>
        </Field>
        {ds.period && (
          <Field label={`${ds.period.label}${ds.period.required ? " (required)" : ""}`} hint={ds.period.maxDays ? `Up to ${ds.period.maxDays} days` : undefined}>
            <PeriodPicker kind={ds.period.kind} required={ds.period.required} presets={meta.presets} value={config.period} onChange={(period) => update({ period })} />
          </Field>
        )}
        <Field label="Sort by">
          <div className="flex gap-2">
            <select className="input" value={config.sort?.column ?? ""} onChange={(e) => update({ sort: e.target.value ? { column: e.target.value, dir: config.sort?.dir ?? "asc" } : undefined })}>
              <option value="">Default order</option>
              {outputKeys.map((k) => <option key={k} value={k}>{k.includes("_") && !ds.columns.some((c) => c.key === k) ? k : label(k)}</option>)}
            </select>
            {config.sort && (
              <select className="input w-28" value={config.sort.dir} onChange={(e) => update({ sort: { column: config.sort!.column, dir: e.target.value as "asc" | "desc" } })}>
                <option value="asc">Asc</option><option value="desc">Desc</option>
              </select>
            )}
          </div>
        </Field>
      </div>

      {!config.groupBy && (
        <div>
          <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Columns</p>
          <div className="flex flex-wrap gap-1.5">
            {ds.columns.map((c) => (
              <label key={c.key} className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-sm ${config.columns.includes(c.key) ? "border-brand-300 bg-brand-50 text-brand-700" : "border-slate-200 text-slate-600"}`}>
                <input type="checkbox" className="sr-only" checked={config.columns.includes(c.key)} onChange={() => toggleColumn(c.key)} />
                {c.label}{c.sensitive && <span className="text-[10px] text-amber-600">pay</span>}
              </label>
            ))}
          </div>
          {config.columns.length > 1 && (
            <div className="mt-3 flex flex-wrap gap-1.5">
              {config.columns.map((key, i) => (
                <span key={key} className="inline-flex items-center gap-1 rounded-md bg-slate-100 px-2 py-0.5 text-xs text-slate-700">
                  {label(key)}
                  <button aria-label="Move left" disabled={i === 0} onClick={() => move(i, -1)}><ArrowUp size={11} className="-rotate-90" /></button>
                  <button aria-label="Move right" disabled={i === config.columns.length - 1} onClick={() => move(i, 1)}><ArrowDown size={11} className="-rotate-90" /></button>
                </span>
              ))}
            </div>
          )}
        </div>
      )}

      <div>
        <div className="mb-2 flex items-center justify-between">
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">Filters</p>
          <button className="btn-secondary !px-2.5 !py-1" onClick={addFilter} disabled={!ds.filters.length}><Plus size={13} /> Add filter</button>
        </div>
        {config.filters.length === 0 && <p className="text-sm text-slate-400">No filters: every row you may see.</p>}
        <div className="space-y-2">
          {config.filters.map((f, i) => {
            const def = ds.filters.find((d) => d.key === f.field) ?? ds.filters[0];
            return (
              <div key={i} className="flex flex-wrap items-center gap-2">
                <select className="input w-48" value={f.field} onChange={(e) => { const d = ds.filters.find((x) => x.key === e.target.value)!; setFilter(i, { field: d.key, op: d.ops[0], value: defaultValue(d.type, d.ops[0], d.options) }); }}>
                  {ds.filters.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
                </select>
                <select className="input w-40" value={f.op} onChange={(e) => { const op = e.target.value as FilterOp; setFilter(i, { op, value: defaultValue(def.type, op, def.options) }); }}>
                  {def.ops.map((op) => <option key={op} value={op}>{OP_LABELS[op]}</option>)}
                </select>
                <FilterValue type={def.type} op={f.op} options={def.options} value={f.value} onChange={(value) => setFilter(i, { value })} />
                <button className="text-slate-400 hover:text-red-600" aria-label="Remove filter" onClick={() => update({ filters: config.filters.filter((_, j) => j !== i) })}><X size={15} /></button>
              </div>
            );
          })}
        </div>
      </div>

      <div>
        <label className="flex items-center gap-2 text-sm text-slate-700">
          <input type="checkbox" checked={!!config.groupBy} onChange={(e) => update({ groupBy: e.target.checked ? { fields: [ds.columns.find((c) => c.groupable)?.key ?? ds.columns[0].key], aggregates: [{ fn: "count" }] } : undefined, sort: undefined })} />
          Group and summarise
        </label>
        {config.groupBy && (
          <div className="mt-3 grid gap-4 md:grid-cols-2">
            <Field label="Group by (up to 3)">
              <div className="space-y-2">
                {config.groupBy.fields.map((key, i) => (
                  <div key={i} className="flex gap-2">
                    <select className="input" value={key} onChange={(e) => update({ groupBy: { ...config.groupBy!, fields: config.groupBy!.fields.map((k, j) => (j === i ? e.target.value : k)) } })}>
                      {ds.columns.filter((c) => c.groupable).map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                    </select>
                    {config.groupBy!.fields.length > 1 && <button aria-label="Remove" onClick={() => update({ groupBy: { ...config.groupBy!, fields: config.groupBy!.fields.filter((_, j) => j !== i) } })}><X size={15} /></button>}
                  </div>
                ))}
                {config.groupBy.fields.length < 3 && <button className="btn-secondary !px-2.5 !py-1" onClick={() => update({ groupBy: { ...config.groupBy!, fields: [...config.groupBy!.fields, ds.columns.find((c) => c.groupable)!.key] } })}><Plus size={13} /> Add</button>}
              </div>
            </Field>
            <Field label="Totals">
              <div className="space-y-2">
                {config.groupBy.aggregates.map((a, i) => (
                  <div key={i} className="flex gap-2">
                    <select className="input w-32" value={a.fn} onChange={(e) => { const fn = e.target.value as Aggregate["fn"]; const next: Aggregate = fn === "count" ? { fn } : { fn, column: a.column ?? numeric[0]?.key }; update({ groupBy: { ...config.groupBy!, aggregates: config.groupBy!.aggregates.map((x, j) => (j === i ? next : x)) } }); }}>
                      <option value="count">Count</option>
                      {numeric.length > 0 && <option value="sum">Sum</option>}
                      {numeric.length > 0 && <option value="avg">Average</option>}
                    </select>
                    {a.fn !== "count" && (
                      <select className="input" value={a.column} onChange={(e) => update({ groupBy: { ...config.groupBy!, aggregates: config.groupBy!.aggregates.map((x, j) => (j === i ? { ...x, column: e.target.value } : x)) } })}>
                        {numeric.map((c) => <option key={c.key} value={c.key}>{c.label}</option>)}
                      </select>
                    )}
                    {config.groupBy!.aggregates.length > 1 && <button aria-label="Remove" onClick={() => update({ groupBy: { ...config.groupBy!, aggregates: config.groupBy!.aggregates.filter((_, j) => j !== i) } })}><X size={15} /></button>}
                  </div>
                ))}
                <button className="btn-secondary !px-2.5 !py-1" onClick={() => update({ groupBy: { ...config.groupBy!, aggregates: [...config.groupBy!.aggregates, { fn: "count" }] } })}><Plus size={13} /> Add</button>
              </div>
            </Field>
          </div>
        )}
      </div>
    </div>
  );
}

function defaultValue(type: FilterType, op: FilterOp, options?: string[]): unknown {
  if (type === "boolean") return true;
  if (op === "between") return ["", ""];
  if (op === "in") return options?.length ? [options[0]] : [];
  if (type === "enum") return options?.[0] ?? "";
  return "";
}

function FilterValue({ type, op, options, value, onChange }: { type: FilterType; op: FilterOp; options?: string[]; value: unknown; onChange: (v: unknown) => void }) {
  if (type === "boolean") {
    return <select className="input w-28" value={value ? "yes" : "no"} onChange={(e) => onChange(e.target.value === "yes")}><option value="yes">Yes</option><option value="no">No</option></select>;
  }
  if (op === "between") {
    const [from, to] = Array.isArray(value) ? (value as string[]) : ["", ""];
    return (
      <span className="flex items-center gap-1">
        <input type="date" className="input w-40" value={from} onChange={(e) => onChange([e.target.value, to])} />
        <span className="text-xs text-slate-400">to</span>
        <input type="date" className="input w-40" value={to} onChange={(e) => onChange([from, e.target.value])} />
      </span>
    );
  }
  if (type === "enum" && op === "in") {
    const list = Array.isArray(value) ? (value as string[]) : [];
    return (
      <select multiple className="input h-24 w-48" value={list} onChange={(e) => onChange([...e.target.selectedOptions].map((o) => o.value))}>
        {options?.map((o) => <option key={o} value={o}>{o}</option>)}
      </select>
    );
  }
  if (type === "enum") return <select className="input w-48" value={String(value)} onChange={(e) => onChange(e.target.value)}>{options?.map((o) => <option key={o} value={o}>{o}</option>)}</select>;
  if (op === "in") {
    const text = Array.isArray(value) ? (value as string[]).join(", ") : "";
    return <input className="input w-64" placeholder="Comma-separated values" defaultValue={text} onBlur={(e) => onChange(e.target.value.split(",").map((s) => s.trim()).filter(Boolean))} />;
  }
  if (type === "date") return <input type="date" className="input w-44" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
  if (type === "number") return <input type="number" className="input w-36" value={String(value ?? "")} onChange={(e) => onChange(e.target.value === "" ? "" : Number(e.target.value))} />;
  return <input className="input w-56" value={String(value ?? "")} onChange={(e) => onChange(e.target.value)} />;
}

function PeriodPicker({ kind, required, presets, value, onChange }: { kind: "range" | "month"; required: boolean; presets: string[]; value?: Period; onChange: (p?: Period) => void }) {
  if (kind === "month") {
    const month = value?.kind === "month" ? value.month : "previous";
    const custom = month !== "current" && month !== "previous";
    return (
      <div className="flex gap-2">
        <select className="input" value={custom ? "custom" : month} onChange={(e) => onChange({ kind: "month", month: e.target.value === "custom" ? new Date().toISOString().slice(0, 7) : e.target.value })}>
          <option value="current">This month</option><option value="previous">Last month</option><option value="custom">Choose…</option>
        </select>
        {custom && <input type="month" className="input" value={month} onChange={(e) => onChange({ kind: "month", month: e.target.value })} />}
      </div>
    );
  }
  const mode = value?.kind === "dates" ? "dates" : value?.kind === "relative" ? value.preset : "";
  return (
    <div className="space-y-2">
      <select className="input" value={mode} onChange={(e) => {
        const v = e.target.value;
        if (!v) onChange(undefined);
        else if (v === "dates") { const today = new Date().toISOString().slice(0, 10); onChange({ kind: "dates", from: today, to: today }); }
        else onChange({ kind: "relative", preset: v });
      }}>
        {!required && <option value="">Any date</option>}
        {presets.map((p) => <option key={p} value={p}>{PRESET_LABELS[p] ?? p}</option>)}
        <option value="dates">Choose dates…</option>
      </select>
      {value?.kind === "dates" && (
        <div className="flex items-center gap-1">
          <input type="date" className="input" value={value.from} onChange={(e) => onChange({ ...value, from: e.target.value })} />
          <span className="text-xs text-slate-400">to</span>
          <input type="date" className="input" value={value.to} onChange={(e) => onChange({ ...value, to: e.target.value })} />
        </div>
      )}
    </div>
  );
}

function ResultTable({ title, result, onClose }: { title: string; result: Result; onClose: () => void }) {
  return (
    <Card
      title={title}
      subtitle={`${result.rowCount} row${result.rowCount === 1 ? "" : "s"}${result.period ? ` · ${result.period.from} to ${result.period.to}` : ""}${result.truncated ? ` · more rows exist (showing the first ${result.rowCount}); export CSV for up to the full limit` : ""}`}
      action={<button className="btn-secondary !px-3 !py-1.5" onClick={onClose}><X size={13} /> Close</button>}
    >
      {result.rows.length === 0 ? <EmptyState title="No rows match" /> : (
        <div className="max-h-[480px] overflow-auto">
          <table className="w-full min-w-[720px]">
            <thead className="sticky top-0 border-b border-slate-100 bg-white">
              <tr>{result.columns.map((c) => <th key={c.key} className={`th ${c.type === "number" || c.type === "money" ? "text-right" : ""}`}>{c.label}</th>)}</tr>
            </thead>
            <tbody className="divide-y divide-slate-50">
              {result.rows.map((row, i) => (
                <tr key={i} className="hover:bg-slate-50/60">
                  {result.columns.map((c) => <td key={c.key} className={`td ${c.type === "number" || c.type === "money" ? "text-right tabular-nums" : ""}`}>{show(row[c.key] ?? null, c.type)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

function SaveModal({ config, editing, dataset, onClose, onSaved, requestBody }: {
  config: Config; editing: Saved | null; dataset: DatasetInfo | null; onClose: () => void; onSaved: (r: Saved, warnings: string[]) => void; requestBody: (c: Config) => { config: unknown };
}) {
  const [name, setName] = useState(editing?.name ?? "");
  const [roles, setRoles] = useState<string[]>(editing?.sharedRoles ?? []);
  const [frequency, setFrequency] = useState<Saved["frequency"]>(editing?.frequency ?? "NONE");
  const [day, setDay] = useState<number>(editing?.scheduleDay ?? 1);
  const [recipients, setRecipients] = useState<string[]>(editing?.recipientIds ?? []);
  const [people, setPeople] = useState<Person[]>([]);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<{ users: Person[] }>("/api/reports/saved?recipients=1").then((d) => setPeople(d.users)).catch(() => setPeople([]));
  }, []);

  async function submit() {
    setBusy(true); setError(null);
    const body = {
      name, config: requestBody(config).config, sharedRoles: roles, frequency,
      scheduleDay: frequency === "WEEKLY" ? Math.min(day, 6) : frequency === "MONTHLY" ? Math.max(1, Math.min(day, 28)) : null,
      recipientIds: frequency === "NONE" ? [] : recipients,
    };
    try {
      const data = editing
        ? await patch<{ report: Saved; warnings: string[] }>(`/api/reports/saved/${editing.id}`, body)
        : await post<{ report: Saved; warnings: string[] }>("/api/reports/saved", body);
      onSaved(data.report, data.warnings ?? []);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Save failed");
    }
    setBusy(false);
  }

  // Pay, bank and statutory fields this report uses, and the chosen roles
  // whose grants do not include them: those people could not run it.
  const payFields = dataset ? [...new Set([...config.columns, ...(config.groupBy?.fields ?? []), ...(config.groupBy?.aggregates.map((a) => a.column ?? "") ?? []), ...config.filters.map((f) => f.field)])]
    .map((key) => dataset.columns.find((c) => c.key === key && c.sensitive)?.label).filter((l): l is string => !!l) : [];
  const payBlocked = payFields.length && dataset?.payRoles ? roles.filter((r) => !dataset.payRoles!.includes(r)) : [];

  const shown = people.filter((p) => !q || `${p.name} ${p.email} ${p.employeeCode ?? ""}`.toLowerCase().includes(q.toLowerCase())).slice(0, 50);

  return (
    <Modal open onClose={onClose} title={editing ? "Save changes" : "Save report"} wide>
      <div className="space-y-4">
        {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
        <Field label="Name"><input className="input" value={name} maxLength={120} onChange={(e) => setName(e.target.value)} /></Field>
        <Field label="Share with roles" hint="People in these roles can run it — always with their own permissions, never yours.">
          <div className="flex flex-wrap gap-3">
            {ROLES.map((r) => (
              <label key={r} className="flex items-center gap-1.5 text-sm">
                <input type="checkbox" checked={roles.includes(r)} onChange={(e) => setRoles(e.target.checked ? [...roles, r] : roles.filter((x) => x !== r))} /> {r}
              </label>
            ))}
          </div>
          {payBlocked.length > 0 && (
            <p role="alert" className="mt-2 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-800">
              {payBlocked.join(", ")} cannot see pay, bank and statutory fields ({payFields.join(", ")}), so they will not be able to run this report. Remove those fields or share it only with roles that may see pay.
            </p>
          )}
        </Field>
        <div className="grid gap-4 md:grid-cols-2">
          <Field label="Schedule">
            <select className="input" value={frequency} onChange={(e) => { const f = e.target.value as Saved["frequency"]; setFrequency(f); setDay(f === "WEEKLY" ? 1 : 1); }}>
              <option value="NONE">Not scheduled</option><option value="DAILY">Daily</option><option value="WEEKLY">Weekly</option><option value="MONTHLY">Monthly</option>
            </select>
          </Field>
          {frequency === "WEEKLY" && (
            <Field label="Weekday"><select className="input" value={day} onChange={(e) => setDay(Number(e.target.value))}>{WEEKDAYS.map((w, i) => <option key={w} value={i}>{w}</option>)}</select></Field>
          )}
          {frequency === "MONTHLY" && (
            <Field label="Day of month" hint="1 to 28"><input type="number" min={1} max={28} className="input" value={day} onChange={(e) => setDay(Number(e.target.value))} /></Field>
          )}
        </div>
        {frequency !== "NONE" && (
          <Field label="Recipients" hint="Each recipient gets their own copy built with their permissions; people who cannot see the data are skipped. None chosen = you.">
            <input className="input mb-2" placeholder="Search people" value={q} onChange={(e) => setQ(e.target.value)} />
            <div className="max-h-48 space-y-1 overflow-y-auto rounded-lg border border-slate-100 p-2">
              {shown.map((p) => (
                <label key={p.id} className="flex items-center gap-2 text-sm">
                  <input type="checkbox" checked={recipients.includes(p.id)} onChange={(e) => setRecipients(e.target.checked ? [...recipients, p.id] : recipients.filter((x) => x !== p.id))} />
                  <span>{p.name}</span><span className="text-xs text-slate-400">{p.role}</span>
                </label>
              ))}
              {shown.length === 0 && <p className="text-sm text-slate-400">Nobody found</p>}
            </div>
            {recipients.length > 0 && <p className="mt-1 text-xs text-slate-500">{recipients.length} selected</p>}
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <button className="btn-secondary" onClick={onClose}>Cancel</button>
          <button className="btn-primary" onClick={submit} disabled={busy || !name.trim()}><Save size={15} /> {busy ? "Saving…" : "Save"}</button>
        </div>
      </div>
    </Modal>
  );
}

function SnapshotsModal({ report, highlight, onClose }: { report: Saved; highlight: string | null; onClose: () => void }) {
  const [snapshots, setSnapshots] = useState<Snapshot[] | null>(null);
  useEffect(() => {
    api<{ snapshots: Snapshot[] }>(`/api/reports/saved/${report.id}/snapshots`).then((d) => setSnapshots(d.snapshots)).catch((e: Error) => { toast.error(e.message); setSnapshots([]); });
  }, [report.id]);

  async function download(s: Snapshot) {
    try {
      await downloadGet(`/api/reports/saved/${report.id}/snapshots/${s.id}`, `${report.name}.csv`);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Download failed");
    }
  }

  return (
    <Modal open onClose={onClose} title={`Snapshots: ${report.name}`}>
      <p className="mb-3 text-xs text-slate-500">Copies delivered to you by the schedule. Each is kept for 30 days and only you can download yours.</p>
      {!snapshots ? <Spinner /> : snapshots.length === 0 ? <EmptyState title="No snapshots for you yet" /> : (
        <ul className="divide-y divide-slate-100">
          {snapshots.map((s) => (
            <li key={s.id} className={`flex items-center justify-between gap-3 py-2 text-sm ${s.id === highlight ? "bg-brand-50" : ""}`}>
              <span>{fmtStamp(s.generatedAt)} · {s.rowCount} rows</span>
              {s.expired ? <Badge tone="slate">expired</Badge> : <button className="btn-secondary !px-2.5 !py-1" onClick={() => download(s)}><Download size={13} /> CSV</button>}
            </li>
          ))}
        </ul>
      )}
    </Modal>
  );
}
