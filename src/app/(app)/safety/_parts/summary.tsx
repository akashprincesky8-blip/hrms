"use client";

import { useEffect, useState } from "react";
import { StatCard } from "@/components/ui";
import { api } from "@/lib/client";

interface Summary {
  total: number; byType: Record<string, number>; bySeverity: Record<string, number>; byStatus: Record<string, number>;
  lostDays: number; lostTimeInjuries: number; reportablePending: number; openOverdueActions: number; ltifr: number | null; manHours: number | null;
}

/**
 * Period tiles. LTIFR appears only once the user enters the period's man-hours,
 * and only for a plant or company view (`rates`): a frequency rate over the
 * few incidents one employee reported or was involved in means nothing.
 */
export function SummaryTiles({ from, to, locationId, refreshKey, rates = true }: { from: string; to: string; locationId: string; refreshKey: number; rates?: boolean }) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [period, setPeriod] = useState<{ from: string; to: string } | null>(null);
  const [manHours, setManHours] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const params = new URLSearchParams();
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    if (locationId) params.set("locationId", locationId);
    if (rates && manHours.trim() && Number(manHours) > 0) params.set("manHours", manHours.trim());
    const timer = setTimeout(() => {
      api<{ summary: Summary; period: { from: string; to: string } }>(`/api/safety/incidents/summary?${params}`)
        .then((r) => { setSummary(r.summary); setPeriod(r.period); setError(null); })
        .catch((e) => setError(e instanceof Error ? e.message : "Could not load the summary"));
    }, 250);
    return () => clearTimeout(timer);
  }, [from, to, locationId, manHours, refreshKey, rates]);

  if (error) return <p role="alert" className="text-xs text-red-600">{error}</p>;
  if (!summary) return null;
  const serious = (summary.bySeverity.HIGH ?? 0) + (summary.bySeverity.CRITICAL ?? 0);
  return (
    <div className="space-y-2">
      <div className={`grid gap-3 sm:grid-cols-3 ${rates ? "lg:grid-cols-6" : "lg:grid-cols-5"}`}>
        <StatCard label="Incidents" value={summary.total} hint={`${summary.byType.NEAR_MISS ?? 0} near misses · ${summary.byType.INJURY ?? 0} injuries`} />
        <StatCard label="High / critical" value={serious} tone={serious ? "red" : "green"} hint={`${summary.byStatus.OPEN ?? 0} open · ${summary.byStatus.INVESTIGATING ?? 0} investigating`} />
        <StatCard label="Lost-time injuries" value={summary.lostTimeInjuries} tone={summary.lostTimeInjuries ? "red" : "green"} hint={`${summary.lostDays} ${summary.lostDays === 1 ? "day" : "days"} lost`} />
        <StatCard label="Overdue actions" value={summary.openOverdueActions} tone={summary.openOverdueActions ? "amber" : "green"} hint="Open incidents, as of today" />
        <StatCard label="Reports pending" value={summary.reportablePending} tone={summary.reportablePending ? "amber" : "green"} hint="Reportable, authority not yet told" />
        {rates && <StatCard label="LTIFR" value={summary.ltifr ?? "—"} tone="brand" hint={summary.ltifr == null ? "Enter man-hours to compute" : "Per million man-hours"} />}
      </div>
      <div className="flex flex-wrap items-center gap-2 text-xs text-slate-500">
        {period && <span>Period {period.from} to {period.to}.{rates ? "" : " Incidents you reported or that involve you."}</span>}
        {rates && (
          <label className="flex items-center gap-1">
            Man-hours worked in the period
            <input aria-label="Man-hours worked" type="number" min={1} className="input !w-36 !py-1" value={manHours} onChange={(e) => setManHours(e.target.value)} placeholder="from your records" />
          </label>
        )}
      </div>
    </div>
  );
}
