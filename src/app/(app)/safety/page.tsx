"use client";

import { useCallback, useEffect, useState } from "react";
import { HardHat, Plus, Search } from "lucide-react";
import { api } from "@/lib/client";
import { Card, EmptyState, Spinner } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { ErrorNote, type ListData, SeverityBadge, StatusBadge, personLabel, when } from "./_parts/shared";
import { ReportDialog } from "./_parts/report-dialog";
import { IncidentPanel } from "./_parts/detail";
import { SummaryTiles } from "./_parts/summary";

/**
 * Safety incident register. Everyone may report; the list shows what the
 * viewer's safety.incidents.view scope covers; those with
 * safety.incidents.manage investigate, close and reopen from the panel.
 */
export default function SafetyPage() {
  const [filters, setFilters] = useState({ q: "", status: "", severity: "", type: "", locationId: "", from: "", to: "" });
  const [page, setPage] = useState(1);
  const [data, setData] = useState<ListData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [reporting, setReporting] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);

  const load = useCallback(async () => {
    const params = new URLSearchParams({ page: String(page), pageSize: "25" });
    for (const [key, value] of Object.entries(filters)) if (value.trim()) params.set(key, value.trim());
    try {
      setData(await api<ListData>(`/api/safety/incidents?${params}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [filters, page]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);

  // Notification links open one incident: /safety?id=...
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get("id");
    if (id) setOpenId(id);
  }, []);

  const set = (key: keyof typeof filters) => (value: string) => { setFilters((f) => ({ ...f, [key]: value })); setPage(1); };
  const refresh = async () => { setRefreshKey((k) => k + 1); await load(); };
  const viewer = data?.viewer;
  const pages = data?.pagination.totalPages ?? 1;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><HardHat size={18} /> Safety incidents</h1>
          <p className="text-sm text-slate-500">Near misses, injuries, property damage and hazards: report, investigate and close</p>
        </div>
        {viewer?.canReport && <button className="btn-primary" onClick={() => setReporting(true)}><Plus size={15} /> Report an incident</button>}
      </div>

      <ErrorNote message={error} />
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}

      {viewer && (viewer.viewScope !== "NONE" || viewer.canManage) && <SummaryTiles from={filters.from} to={filters.to} locationId={filters.locationId} refreshKey={refreshKey} rates={viewer.viewScope !== "OWN" || viewer.canManage} />}

      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-[200px] flex-1">
          <Search size={15} className="absolute left-3 top-2.5 text-slate-400" aria-hidden />
          <input aria-label="Search incident no. or area" placeholder="Search incident no. or area..." className="input pl-9" value={filters.q} onChange={(e) => set("q")(e.target.value)} />
        </div>
        <select aria-label="Status" className="input w-44" value={filters.status} onChange={(e) => set("status")(e.target.value)}>
          <option value="">All statuses</option>
          {data?.statuses.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <select aria-label="Severity" className="input w-36" value={filters.severity} onChange={(e) => set("severity")(e.target.value)}>
          <option value="">All severities</option>
          {data?.severities.map((s) => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>
        <select aria-label="Kind" className="input w-40" value={filters.type} onChange={(e) => set("type")(e.target.value)}>
          <option value="">All kinds</option>
          {data?.types.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
        </select>
        {data && data.plants.length > 1 && (
          <select aria-label="Plant" className="input w-40" value={filters.locationId} onChange={(e) => set("locationId")(e.target.value)}>
            <option value="">All plants</option>
            {data.plants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        )}
        <input aria-label="From" type="date" className="input w-40" value={filters.from} onChange={(e) => set("from")(e.target.value)} />
        <input aria-label="To" type="date" className="input w-40" value={filters.to} onChange={(e) => set("to")(e.target.value)} />
      </div>

      <Card>
        {!data ? <Spinner /> : data.incidents.length === 0 ? (
          <EmptyState title="No incidents" hint={viewer?.viewScope === "OWN" ? "Incidents you reported, or that involve you, appear here." : undefined} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[820px]">
              <thead className="border-b border-slate-100">
                <tr><th className="th">Incident</th><th className="th">Plant</th><th className="th">Happened</th><th className="th">Severity</th><th className="th">Status</th><th className="th">Action</th><th className="th"></th></tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.incidents.map((i) => (
                  <tr key={i.id} className="hover:bg-slate-50/60">
                    <td className="td">
                      <p className="font-medium">{i.incidentNo ?? "Unnumbered"}</p>
                      <p className="text-[11px] text-slate-500">{i.typeLabel}{i.injured ? ` · ${personLabel(i.injured)}` : ""}{i.lostTime ? ` · ${i.lostDays} ${i.lostDays === 1 ? "day" : "days"} lost` : ""}</p>
                    </td>
                    <td className="td text-xs text-slate-600">{i.plant?.name ?? "No plant"}{i.area && <p className="text-[11px] text-slate-400">{i.area}</p>}</td>
                    <td className="td text-xs text-slate-600">{when(i.occurredAt ?? i.reportedAt)}</td>
                    <td className="td"><SeverityBadge incident={i} /></td>
                    <td className="td">
                      <StatusBadge incident={i} />
                      {i.reportPending && <p className="mt-0.5 text-[11px] text-amber-700">Authority report pending</p>}
                    </td>
                    <td className="td text-xs">
                      {i.actionDueOn ? <span className={i.actionOverdue ? "font-medium text-red-700" : "text-slate-600"}>Due {fmtDate(i.actionDueOn)}{i.actionOverdue ? " (overdue)" : ""}</span> : "—"}
                    </td>
                    <td className="td text-right"><button className="btn-secondary !px-2.5 !py-1.5" onClick={() => setOpenId(i.id)} aria-label={`Open incident ${i.incidentNo ?? ""}`}>Open</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data && pages > 1 && (
          <div className="mt-3 flex items-center justify-end gap-2 text-xs text-slate-500">
            <span>Page {data.pagination.page} of {pages} · {data.pagination.total} incidents</span>
            <button className="btn-secondary !py-1" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>Previous</button>
            <button className="btn-secondary !py-1" disabled={page >= pages} onClick={() => setPage((p) => p + 1)}>Next</button>
          </div>
        )}
      </Card>

      {reporting && data && (
        <ReportDialog data={data} onClose={() => setReporting(false)} onDone={async (no) => { setReporting(false); setMessage(`Incident ${no} reported. The safety team has been told.`); await refresh(); }} />
      )}
      {openId && data && <IncidentPanel id={openId} data={data} onClose={() => setOpenId(null)} onChanged={() => void refresh()} />}
    </div>
  );
}
