"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, ChevronRight, Search, Users, Building2 } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner } from "@/components/ui";
import { lifecycleTone } from "../separations/tone";

interface Person {
  id: string; name: string; employeeCode: string; designation: string | null; lifecycle: string;
  department: { id: string; name: string } | null; plant: { id: string; name: string } | null; children: Person[];
}
interface Dept {
  id: string; name: string; code: string; plant: { id: string; name: string } | null; headcount: number | null;
  head: { id: string; name: string; employeeCode: string; designation: string | null; exited: boolean } | null; children: Dept[];
}
interface Chart { scope: string; total: number; people: Person[]; departments: Dept[]; locations: { id: string; name: string }[]; viewerEmployeeId: string | null }

/** One row of the tree view, independent of what it shows. */
interface Item { id: string; search: string; content: ReactNode; children: Item[] }

function personItems(nodes: Person[], me: string | null): Item[] {
  return nodes.map((p) => ({
    id: p.id,
    search: `${p.name} ${p.employeeCode} ${p.designation ?? ""} ${p.department?.name ?? ""} ${p.plant?.name ?? ""}`.toLowerCase(),
    content: (
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className={`font-medium ${p.id === me ? "text-brand-700" : "text-slate-800"}`}>{p.name}</span>
        <span className="text-xs text-slate-500">{p.employeeCode}</span>
        <span className="text-xs text-slate-600">{p.designation ?? "No designation"}</span>
        <span className="text-xs text-slate-400">{[p.department?.name, p.plant?.name].filter(Boolean).join(" · ")}</span>
        {p.lifecycle !== "Live" && <Badge tone={lifecycleTone(p.lifecycle)}>{p.lifecycle}</Badge>}
        {p.children.length > 0 && <span className="text-[11px] text-slate-400">{p.children.length} direct</span>}
      </span>
    ),
    children: personItems(p.children, me),
  }));
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const countDepts = (nodes: Dept[]): number => nodes.reduce((sum, d) => sum + 1 + countDepts(d.children), 0);

function deptItems(nodes: Dept[]): Item[] {
  return nodes.map((d) => ({
    id: d.id,
    search: `${d.name} ${d.code} ${d.head?.name ?? ""} ${d.plant?.name ?? ""}`.toLowerCase(),
    content: (
      <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="font-medium text-slate-800">{d.name}</span>
        <span className="text-xs text-slate-500">{d.code}</span>
        <span className="text-xs text-slate-600">Head: {d.head ? `${d.head.name}${d.head.designation ? ` (${d.head.designation})` : ""}` : "—"}</span>
        {d.head?.exited && <Badge tone="red">Head has exited</Badge>}
        <span className="text-xs text-slate-400">{d.plant?.name ?? "All plants"}</span>
        {d.headcount != null && <Badge>{plural(d.headcount, "person", "people")}</Badge>}
      </span>
    ),
    children: deptItems(d.children),
  }));
}

/** Keep matches and their ancestors; returns the ids to expand so matches show. */
function filterItems(items: Item[], term: string, open: Set<string>): Item[] {
  const out: Item[] = [];
  for (const item of items) {
    const children = filterItems(item.children, term, open);
    if (item.search.includes(term) || children.length) {
      if (children.length) open.add(item.id);
      out.push({ ...item, children });
    }
  }
  return out;
}

function TreeView({ items, label, expanded, setExpanded }: { items: Item[]; label: string; expanded: Set<string>; setExpanded: (next: Set<string>) => void }) {
  const [focused, setFocused] = useState<string | null>(null);
  const refs = useRef(new Map<string, HTMLLIElement>());

  // Visible rows in order, with parent links, for keyboard movement.
  const visible = useMemo(() => {
    const rows: { item: Item; parent: string | null; level: number }[] = [];
    const walk = (list: Item[], parent: string | null, level: number) => {
      for (const item of list) {
        rows.push({ item, parent, level });
        if (item.children.length && expanded.has(item.id)) walk(item.children, item.id, level + 1);
      }
    };
    walk(items, null, 1);
    return rows;
  }, [items, expanded]);
  const current = visible.find((r) => r.item.id === focused) ? focused : visible[0]?.item.id ?? null;

  const focus = (id: string | undefined | null) => { if (!id) return; setFocused(id); refs.current.get(id)?.focus(); };
  const toggle = (id: string, open?: boolean) => {
    const next = new Set(expanded);
    if (open ?? !next.has(id)) next.add(id); else next.delete(id);
    setExpanded(next);
  };

  function onKey(e: KeyboardEvent, index: number) {
    const row = visible[index];
    const hasChildren = row.item.children.length > 0;
    const isOpen = expanded.has(row.item.id);
    switch (e.key) {
      case "ArrowDown": focus(visible[index + 1]?.item.id); break;
      case "ArrowUp": focus(visible[index - 1]?.item.id); break;
      case "Home": focus(visible[0]?.item.id); break;
      case "End": focus(visible[visible.length - 1]?.item.id); break;
      case "ArrowRight":
        if (hasChildren && !isOpen) toggle(row.item.id, true);
        else if (hasChildren) focus(row.item.children[0].id);
        break;
      case "ArrowLeft":
        if (hasChildren && isOpen) toggle(row.item.id, false);
        else focus(row.parent);
        break;
      case "Enter": case " ":
        if (hasChildren) toggle(row.item.id);
        break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  const render = (list: Item[], level: number): ReactNode => list.map((item) => {
    const index = visible.findIndex((r) => r.item.id === item.id);
    const hasChildren = item.children.length > 0;
    const isOpen = expanded.has(item.id);
    return (
      <li key={item.id} role="treeitem" aria-level={level} aria-expanded={hasChildren ? isOpen : undefined} aria-selected={current === item.id}
        tabIndex={current === item.id ? 0 : -1} ref={(el) => { if (el) refs.current.set(item.id, el); else refs.current.delete(item.id); }}
        onKeyDown={(e) => onKey(e, index)} onFocus={(e) => { if (e.target === e.currentTarget) setFocused(item.id); }}
        className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-brand-500">
        <div className="flex items-start gap-1 rounded-md px-1 py-1.5 hover:bg-slate-50" style={{ paddingLeft: `${(level - 1) * 1.1 + 0.25}rem` }}>
          {hasChildren ? (
            <button type="button" tabIndex={-1} aria-hidden className="mt-0.5 rounded p-0.5 text-slate-500 hover:bg-slate-200" onClick={() => { toggle(item.id); focus(item.id); }}>
              {isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
            </button>
          ) : <span className="inline-block w-[22px]" aria-hidden />}
          <div className="min-w-0 flex-1" onClick={() => focus(item.id)}>{item.content}</div>
        </div>
        {hasChildren && isOpen && <ul role="group" className="border-l border-slate-100 ml-3">{render(item.children, level + 1)}</ul>}
      </li>
    );
  });

  return <ul role="tree" aria-label={label} className="space-y-0.5">{render(items, 1)}</ul>;
}

/** Ids down to `depth` levels, so a big chart opens with its top layers only. */
function topLevels(items: Item[], depth: number, into = new Set<string>()): Set<string> {
  if (depth <= 0) return into;
  for (const item of items) if (item.children.length) { into.add(item.id); topLevels(item.children, depth - 1, into); }
  return into;
}

function allIds(items: Item[], into = new Set<string>()): Set<string> {
  for (const item of items) if (item.children.length) { into.add(item.id); allIds(item.children, into); }
  return into;
}

export default function OrgChartPage() {
  const [view, setView] = useState<"people" | "departments">("people");
  const [locationId, setLocationId] = useState("");
  const [q, setQ] = useState("");
  const [data, setData] = useState<Chart | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const load = useCallback(async () => {
    try {
      const chart = await api<Chart>(`/api/org-chart${locationId ? `?locationId=${encodeURIComponent(locationId)}` : ""}`);
      setData(chart);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [locationId]);
  useEffect(() => { void load(); }, [load]);

  const items = useMemo(() => !data ? [] : view === "people" ? personItems(data.people, data.viewerEmployeeId) : deptItems(data.departments), [data, view]);
  useEffect(() => { setExpanded(topLevels(items, 2)); }, [items]);

  const term = q.trim().toLowerCase();
  const { shown, searchOpen } = useMemo(() => {
    if (!term) return { shown: items, searchOpen: null as Set<string> | null };
    const open = new Set<string>();
    return { shown: filterItems(items, term, open), searchOpen: open };
  }, [items, term]);

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Org chart</h1>
          <p className="text-sm text-slate-500">
            {!data ? "Reporting lines and departments"
              : view === "departments" ? `${plural(countDepts(data.departments), "department", "departments")} · company structure`
              : `${plural(data.total, "person", "people")} · ${data.scope === "TEAM" ? "your team" : data.scope === "OWN" ? "your reporting line" : "current staff"}`}
          </p>
        </div>
        <div role="group" aria-label="View" className="inline-flex rounded-lg border border-slate-200 p-0.5">
          {([["people", "Reporting", Users], ["departments", "Departments", Building2]] as const).map(([value, label, Icon]) => (
            <button key={value} type="button" aria-pressed={view === value} onClick={() => setView(value)}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-sm ${view === value ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-100"}`}>
              <Icon size={14} aria-hidden /> {label}
            </button>
          ))}
        </div>
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}

      <div className="flex flex-wrap gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search size={15} className="absolute left-3 top-2.5 text-slate-400" aria-hidden />
          <input aria-label="Search the chart" placeholder={view === "people" ? "Search name, code, designation..." : "Search department or head..."} className="input pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {!!data?.locations.length && (
          <select aria-label="Plant" className="input w-48" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
            <option value="">All plants</option>
            {data.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
          </select>
        )}
        <button type="button" className="btn-secondary" onClick={() => setExpanded(allIds(items))}>Expand all</button>
        <button type="button" className="btn-secondary" onClick={() => setExpanded(new Set())}>Collapse all</button>
      </div>

      <Card>
        {!data ? <Spinner /> : shown.length === 0 ? <EmptyState title={term ? "Nothing matches your search" : "Nobody to show"} /> : (
          <div className="overflow-x-auto">
            <TreeView items={shown} label={view === "people" ? "Reporting lines" : "Departments"}
              expanded={searchOpen ? new Set([...expanded, ...searchOpen]) : expanded} setExpanded={setExpanded} />
          </div>
        )}
      </Card>
      <p className="text-xs text-slate-500">Keyboard: arrow keys move and open or close branches, Home/End jump, Enter toggles.</p>
    </div>
  );
}
