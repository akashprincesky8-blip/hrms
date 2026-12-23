"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ChevronRight, Settings2, Target } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Spinner } from "@/components/ui";
import { cn } from "@/lib/utils";
import { APPRAISAL_TONE, CYCLE_LABEL } from "./_lib/ui";

interface CycleRef { id: string; name: string; status: string }
interface FinalRef { label: string; rating: number | null }
interface ListView {
  mine: { id: string; status: string; statusLabel: string; cycle: CycleRef; final: FinalRef | null }[];
  team: {
    id: string; status: string; statusLabel: string; cycle: CycleRef; final: FinalRef | null;
    employee: { id: string; employeeCode: string; name: string; designation: string | null; directReport: boolean };
    selfScore: number | null; managerScore: number | null;
  }[];
  cycles: { id: string; name: string; status: string }[];
  viewer: { canCalibrate: boolean; canManageCycles: boolean; canReview: boolean; hasEmployee: boolean };
}

/** What the team list should nudge a reviewer to do next. */
function teamAction(status: string, cycleStatus: string): string | null {
  if (status === "GOALS_SUBMITTED") return "Approve goals";
  if (cycleStatus === "REVIEW" && status === "SELF_SUBMITTED") return "Write review";
  return null;
}

export default function PerformancePage() {
  const [tab, setTab] = useState<"mine" | "team">("mine");
  const [cycleId, setCycleId] = useState("");
  const [view, setView] = useState<ListView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const qs = cycleId ? `?cycleId=${encodeURIComponent(cycleId)}` : "";
      const data = await api<ListView>(`/api/performance/appraisals${qs}`);
      setView(data);
      setError(null);
      if (!data.viewer.hasEmployee && data.team.length) setTab("team");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
      setView(null);
    }
    setLoading(false);
  }, [cycleId]);

  useEffect(() => { void load(); }, [load]);

  const showTeam = !!view && (view.team.length > 0 || view.viewer.canReview);
  const pendingTeam = view?.team.filter((row) => teamAction(row.status, row.cycle.status)).length ?? 0;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><Target size={18} /> Performance</h1>
          <p className="text-sm text-slate-500">Goals, self review, manager review and calibration for each appraisal cycle</p>
        </div>
        <div className="flex flex-wrap items-end gap-2">
          {view && view.cycles.length > 0 && (
            <Field label="Cycle">
              <select className="input" value={cycleId} onChange={(e) => setCycleId(e.target.value)}>
                <option value="">All cycles</option>
                {view.cycles.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </Field>
          )}
          {view?.viewer.canCalibrate && <Link href="/performance/cycles" className="btn-secondary"><Settings2 size={15} /> Cycles &amp; calibration</Link>}
        </div>
      </div>

      {showTeam && (
        <div className="flex flex-wrap gap-1" role="tablist" aria-label="View">
          {([["mine", "My appraisals"], ["team", `Team reviews${pendingTeam ? ` (${pendingTeam})` : ""}`]] as const).map(([value, label]) => (
            <button key={value} role="tab" aria-selected={tab === value} onClick={() => setTab(value)}
              className={cn("rounded-lg px-3 py-1.5 text-xs font-medium", tab === value ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200")}>
              {label}
            </button>
          ))}
        </div>
      )}

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {loading && !view && <Spinner />}

      {view && tab === "mine" && (
        <Card title="My appraisals" subtitle="Set your goals, then write your self review when the cycle opens reviews">
          {view.mine.length === 0 ? (
            <EmptyState title="No appraisal for you yet" hint="HR launches appraisals when a cycle starts" />
          ) : (
            <ul className="divide-y divide-slate-100">
              {view.mine.map((row) => (
                <li key={row.id}>
                  <Link href={`/performance/${encodeURIComponent(row.id)}`} className="flex items-center justify-between gap-3 py-3 hover:bg-slate-50">
                    <div>
                      <p className="font-medium text-slate-800">{row.cycle.name}</p>
                      <p className="text-xs text-slate-500">Cycle: {CYCLE_LABEL[row.cycle.status] ?? row.cycle.status}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      {row.final && <span className="text-sm font-medium text-slate-700">{row.final.label}</span>}
                      <Badge tone={APPRAISAL_TONE[row.status] ?? "slate"}>{row.statusLabel}</Badge>
                      <ChevronRight size={16} className="text-slate-400" />
                    </div>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </Card>
      )}

      {view && tab === "team" && (
        <Card title="Team reviews" subtitle="Approve goal sheets and review your team after their self review">
          {view.team.length === 0 ? (
            <EmptyState title="No team appraisals" hint="Appraisals of your reports appear here once HR launches a cycle" />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr>
                    <th className="py-2 pr-3">Employee</th><th className="py-2 pr-3">Cycle</th><th className="py-2 pr-3">Self score</th>
                    <th className="py-2 pr-3">Manager score</th><th className="py-2 pr-3">Status</th><th className="py-2" />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {view.team.map((row) => {
                    const next = teamAction(row.status, row.cycle.status);
                    return (
                      <tr key={row.id}>
                        <td className="py-2 pr-3">{row.employee.name} <span className="text-xs text-slate-400">{row.employee.employeeCode}</span>
                          <p className="text-xs text-slate-500">{row.employee.designation ?? "-"}{row.employee.directReport ? " · Direct report" : ""}</p></td>
                        <td className="py-2 pr-3">{row.cycle.name}</td>
                        <td className="py-2 pr-3">{row.selfScore ?? "-"}</td>
                        <td className="py-2 pr-3">{row.managerScore ?? "-"}</td>
                        <td className="py-2 pr-3">
                          <Badge tone={APPRAISAL_TONE[row.status] ?? "slate"}>{row.statusLabel}</Badge>
                          {row.final && <p className="mt-0.5 text-xs text-slate-600">{row.final.label}</p>}
                        </td>
                        <td className="py-2 text-right">
                          <Link href={`/performance/${encodeURIComponent(row.id)}`} className={next ? "btn-primary" : "btn-secondary"}>{next ?? "Open"}</Link>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
