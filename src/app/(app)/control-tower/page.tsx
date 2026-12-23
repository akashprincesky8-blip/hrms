"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { ArrowRight, ChevronDown, ChevronUp, Info, RefreshCw } from "lucide-react";
import { api } from "@/lib/client";
import { Card, EmptyState, Spinner } from "@/components/ui";
import { cn, fmtDate, fmtTime } from "@/lib/utils";

type Tone = "ok" | "watch" | "action" | "info";
interface Breakdown { label: string; value: number | string; tone?: Tone; href?: string }
interface Tile {
  key: string; label: string; value: number | string | null; unit?: string; tone: Tone; definition: string;
  href: string | null; state?: "not_set_up" | "company_only"; breakdown?: Breakdown[];
}
interface Section { key: string; title: string; tiles: Tile[]; notes?: string[] }
interface Meta {
  on: string; month: string; lastMonth: string; plantId: string | null; generatedAt: string; allPlants: boolean;
  plants: { id: string; name: string }[]; sections: { key: string; title: string }[];
}
type SectionState = { status: "loading" } | { status: "ready"; section: Section | null } | { status: "error"; message: string };

const REFRESH_MS = 5 * 60_000;

const TONE: Record<Tone, { bar: string; value: string; label: string; dot: string }> = {
  ok: { bar: "border-l-emerald-500", value: "text-emerald-700", label: "OK", dot: "bg-emerald-500" },
  watch: { bar: "border-l-amber-500", value: "text-amber-700", label: "Watch", dot: "bg-amber-500" },
  action: { bar: "border-l-red-500", value: "text-red-700", label: "Action needed", dot: "bg-red-500" },
  info: { bar: "border-l-slate-300", value: "text-slate-800", label: "For information", dot: "bg-slate-300" },
};

function formatValue(tile: Tile): string {
  if (tile.state === "not_set_up") return "Not set up";
  if (tile.state === "company_only") return "Company-wide only";
  if (tile.value === null) return "—";
  if (typeof tile.value === "number") {
    return tile.unit && /^[A-Z]{3}$/.test(tile.unit)
      ? new Intl.NumberFormat("en-IN", { style: "currency", currency: tile.unit, maximumFractionDigits: 0 }).format(tile.value)
      : tile.value.toLocaleString("en-IN");
  }
  return tile.value;
}

function TileCard({ tile }: { tile: Tile }) {
  const [open, setOpen] = useState(false);
  const muted = !!tile.state;
  const tone = TONE[muted ? "info" : tile.tone];
  const showUnit = tile.unit && !/^[A-Z]{3}$/.test(tile.unit) && tile.value !== null && !muted;
  const detailId = `tile-${tile.key.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
  return (
    <div className={cn("flex flex-col rounded-lg border border-l-4 border-slate-200 bg-white p-3", tone.bar)}>
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-medium text-slate-600" title={tile.definition}>{tile.label}</p>
        <span className="flex shrink-0 items-center gap-1 text-[10px] text-slate-500" title={muted ? undefined : tone.label}>
          {!muted && <span className={cn("h-2 w-2 rounded-full", tone.dot)} aria-hidden />}
          <span className="sr-only">{muted ? "" : tone.label}</span>
        </span>
      </div>
      <p className={cn("mt-1 font-bold", muted ? "text-sm text-slate-500" : cn("text-2xl", tone.value))}>
        {formatValue(tile)}
        {showUnit && <span className="ml-1 text-xs font-medium text-slate-500">{tile.unit}</span>}
      </p>
      <div className="mt-auto flex items-center justify-between gap-2 pt-2">
        <button type="button" onClick={() => setOpen((v) => !v)} aria-expanded={open} aria-controls={detailId}
          className="flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-slate-700">
          <Info size={12} /> {open ? "Hide" : "Definition"}{tile.breakdown?.length ? " & detail" : ""}
          {open ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
        </button>
        {tile.href && (
          <Link href={tile.href} className="flex items-center gap-0.5 text-[11px] font-medium text-brand-600 hover:underline">
            Open <ArrowRight size={12} />
          </Link>
        )}
      </div>
      {open && (
        <div id={detailId} className="mt-2 space-y-2 border-t border-slate-100 pt-2">
          <p className="text-[11px] leading-snug text-slate-500">{tile.definition}</p>
          {!!tile.breakdown?.length && (
            <ul className="space-y-0.5 text-[11px]">
              {tile.breakdown.map((row) => (
                <li key={row.label} className="flex items-center justify-between gap-2">
                  <span className="flex min-w-0 items-center gap-1.5 text-slate-600">
                    {row.tone && row.tone !== "info" && <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", TONE[row.tone].dot)} aria-hidden />}
                    <span className="truncate">{row.label}</span>
                  </span>
                  <span className="shrink-0 font-medium text-slate-800">{typeof row.value === "number" ? row.value.toLocaleString("en-IN") : row.value}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

export default function ControlTowerPage() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [plantId, setPlantId] = useState("");
  const [sections, setSections] = useState<Record<string, SectionState>>({});
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const lastLoad = useRef(0);
  const run = useRef(0);
  const shownPlant = useRef<string | null>(null);

  const load = useCallback(async (plant: string) => {
    const id = ++run.current;
    setRefreshing(true);
    lastLoad.current = Date.now();
    const query = plant ? `&plantId=${encodeURIComponent(plant)}` : "";
    try {
      const next = await api<Meta>(`/api/control-tower?${query.slice(1)}`);
      if (id !== run.current) return;
      setMeta(next);
      setError(null);
      // A refresh keeps the figures on screen until new ones arrive; a different plant never shows the old plant's.
      const samePlant = shownPlant.current === plant;
      shownPlant.current = plant;
      setSections((prev) => Object.fromEntries(next.sections.map((s) => [s.key, samePlant && prev[s.key]?.status === "ready" ? prev[s.key] : { status: "loading" as const }])));
      await Promise.all(next.sections.map(async (s) => {
        try {
          const res = await api<{ section: Section | null }>(`/api/control-tower?section=${s.key}${query}`);
          if (id === run.current) setSections((prev) => ({ ...prev, [s.key]: { status: "ready", section: res.section } }));
        } catch (e) {
          if (id === run.current) setSections((prev) => ({ ...prev, [s.key]: { status: "error", message: e instanceof Error ? e.message : "Failed to load" } }));
        }
      }));
    } catch (e) {
      if (id === run.current) setError(e instanceof Error ? e.message : "Failed to load");
    } finally {
      if (id === run.current) setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(plantId); }, [load, plantId]);

  // Refresh every 5 minutes while the tab is visible; catch up when it becomes visible again.
  useEffect(() => {
    const tick = () => { if (document.visibilityState === "visible" && Date.now() - lastLoad.current >= REFRESH_MS) void load(plantId); };
    const timer = window.setInterval(tick, 30_000);
    document.addEventListener("visibilitychange", tick);
    return () => { window.clearInterval(timer); document.removeEventListener("visibilitychange", tick); };
  }, [load, plantId]);

  if (error && !meta) return <p className="text-sm text-red-600">{error}</p>;
  if (!meta) return <Spinner />;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Control tower</h1>
          <p className="text-sm text-slate-500">
            Live operating figures for {fmtDate(meta.on)}. Updated {fmtTime(meta.generatedAt)}; refreshes every 5 minutes while open.
          </p>
        </div>
        <div className="flex items-end gap-2">
          <label className="block">
            <span className="mb-1 block text-xs font-medium text-slate-600">Plant</span>
            <select className="input min-w-[12rem]" value={plantId} onChange={(e) => setPlantId(e.target.value)}>
              <option value="">{meta.allPlants ? "All plants (whole company)" : "All my plants"}</option>
              {meta.plants.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </label>
          <button type="button" className="btn-secondary" onClick={() => void load(plantId)} disabled={refreshing} aria-label="Refresh now">
            <RefreshCw size={14} className={refreshing ? "animate-spin" : undefined} />
          </button>
        </div>
      </div>

      <div className="flex flex-wrap gap-3 text-[11px] text-slate-500">
        {(["action", "watch", "ok", "info"] as const).map((t) => (
          <span key={t} className="flex items-center gap-1"><span className={cn("h-2 w-2 rounded-full", TONE[t].dot)} /> {TONE[t].label}</span>
        ))}
      </div>
      {error && <p className="text-sm text-red-600">{error}</p>}

      {!meta.sections.length && (
        <Card><EmptyState title="Nothing to show" hint="Your role has no section of the control tower. Ask an administrator for the module permissions." /></Card>
      )}

      {meta.sections.map(({ key, title }) => {
        const state = sections[key] ?? { status: "loading" as const };
        if (state.status === "ready" && !state.section) return null;
        const section = state.status === "ready" ? state.section : null;
        return (
          <Card key={key} title={title} subtitle={section?.notes?.join(" ") || undefined}>
            {state.status === "loading" && <Spinner />}
            {state.status === "error" && <p className="text-sm text-red-600">{state.message}</p>}
            {section && (section.tiles.length ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
                {section.tiles.map((tile) => <TileCard key={tile.key} tile={tile} />)}
              </div>
            ) : <EmptyState title="No figures for this section" />)}
          </Card>
        );
      })}
    </div>
  );
}
