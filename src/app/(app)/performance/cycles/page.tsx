"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { ArrowLeft, ChevronRight, Pencil, Plus, Settings2, Trash2 } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { KNOWN_COMPONENTS, slabsProblem, weightageProblem } from "@/lib/performance";
import { CYCLE_LABEL, CYCLE_TONE, NEXT_PHASE, type SlabRow, type WeightRow } from "../_lib/ui";

interface Cycle {
  id: string; name: string; status: string; periodFrom: string; periodTo: string; selfReviewDue: string | null; managerReviewDue: string | null;
  weightage: WeightRow[]; slabs: SlabRow[]; appraisals?: Record<string, number>;
}
interface View { cycles: Cycle[]; viewer: { canManage: boolean; canCalibrate: boolean } }
interface Form {
  id: string | null; status: string; name: string; periodFrom: string; periodTo: string; selfReviewDue: string; managerReviewDue: string;
  weights: { key: string; weight: string }[];
  slabs: { min: string; max: string; label: string; rating: string; incrementPercent: string }[];
}

// Start the editor with the component keys only: HR enters every weight, slab and percent.
const blankForm = (): Form => ({
  id: null, status: "DRAFT", name: "", periodFrom: "", periodTo: "", selfReviewDue: "", managerReviewDue: "",
  weights: [{ key: "goals", weight: "" }, { key: "competencies", weight: "" }],
  slabs: [{ min: "0", max: "", label: "", rating: "1", incrementPercent: "" }, { min: "", max: "100", label: "", rating: "2", incrementPercent: "" }],
});

const formOf = (c: Cycle): Form => ({
  id: c.id, status: c.status, name: c.name, periodFrom: c.periodFrom, periodTo: c.periodTo, selfReviewDue: c.selfReviewDue ?? "", managerReviewDue: c.managerReviewDue ?? "",
  weights: c.weightage.map((w) => ({ key: w.key, weight: String(w.weight) })),
  slabs: c.slabs.map((s) => ({ min: String(s.min), max: String(s.max), label: s.label, rating: String(s.rating), incrementPercent: String(s.incrementPercent ?? 0) })),
});

function payload(form: Form) {
  return {
    name: form.name.trim(), periodFrom: form.periodFrom, periodTo: form.periodTo,
    selfReviewDue: form.selfReviewDue || null, managerReviewDue: form.managerReviewDue || null,
    weightage: Object.fromEntries(form.weights.filter((w) => w.key.trim()).map((w) => [w.key.trim(), Number(w.weight)])),
    slabs: form.slabs.map((s) => ({ min: Number(s.min), max: Number(s.max), label: s.label.trim(), rating: s.rating.trim() ? Number(s.rating) : null, incrementPercent: Number(s.incrementPercent) })),
  };
}

/** Appraisals of a cycle that have not reached a final (approved) result, and the total. */
function progress(cycle: Cycle) {
  const counts = cycle.appraisals ?? {};
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return { total, unfinished: total - (counts.APPROVED ?? 0) };
}

export default function CyclesPage() {
  const [view, setView] = useState<View | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [phase, setPhase] = useState<Cycle | null>(null);
  // Closing with unfinished appraisals needs an explicit acknowledgement.
  const [closeAck, setCloseAck] = useState(false);
  useEffect(() => { setCloseAck(false); }, [phase]);
  const closing = phase?.status === "CALIBRATION" ? progress(phase) : null;

  const load = useCallback(async () => {
    try {
      setView(await api<View>("/api/performance/cycles"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const locked = !!form && !["DRAFT", "OPEN"].includes(form.status);
  const body = form ? payload(form) : null;
  const problem = body ? (locked ? null : weightageProblem(body.weightage) ?? slabsProblem(body.slabs)) : null;
  const weightTotal = form ? form.weights.reduce((sum, w) => sum + (Number(w.weight) || 0), 0) : 0;

  async function save() {
    if (!form || !body) return;
    setBusy(true);
    setFormError(null);
    try {
      if (form.id) await patch(`/api/performance/cycles/${encodeURIComponent(form.id)}`, body);
      else await post("/api/performance/cycles", body);
      toast.success(form.id ? "Cycle updated" : "Cycle created");
      setForm(null);
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Save failed");
    }
    setBusy(false);
  }

  async function movePhase(cycle: Cycle) {
    const next = NEXT_PHASE[cycle.status];
    if (!next) return;
    setBusy(true);
    try {
      await post(`/api/performance/cycles/${encodeURIComponent(cycle.id)}`, { action: next.action });
      toast.success(next.label);
      setPhase(null);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    }
    setBusy(false);
  }

  async function remove(cycle: Cycle) {
    if (!window.confirm(`Delete the draft cycle "${cycle.name}"?`)) return;
    setBusy(true);
    try {
      await del(`/api/performance/cycles/${encodeURIComponent(cycle.id)}`);
      toast.success("Cycle deleted");
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Delete failed");
    }
    setBusy(false);
  }

  const setWeight = (index: number, patchRow: Partial<Form["weights"][number]>) => form && setForm({ ...form, weights: form.weights.map((w, i) => (i === index ? { ...w, ...patchRow } : w)) });
  const setSlab = (index: number, patchRow: Partial<Form["slabs"][number]>) => form && setForm({ ...form, slabs: form.slabs.map((s, i) => (i === index ? { ...s, ...patchRow } : s)) });

  return (
    <div className="space-y-4">
      <Link href="/performance" className="inline-flex items-center gap-1 text-sm text-brand-700 hover:underline"><ArrowLeft size={14} /> Performance</Link>
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><Settings2 size={18} /> Appraisal cycles</h1>
          <p className="text-sm text-slate-500">Weightage and rating slabs are set per cycle and lock once reviews start</p>
        </div>
        {view?.viewer.canManage && <button className="btn-primary" onClick={() => { setForm(blankForm()); setFormError(null); }}><Plus size={15} /> New cycle</button>}
      </div>

      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {!view && !error && <Spinner />}

      {view && (
        <Card title="Cycles">
          {view.cycles.length === 0 ? (
            <EmptyState title="No appraisal cycles yet" hint={view.viewer.canManage ? "Create one with its weightage and rating slabs" : undefined} />
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="text-xs text-slate-500">
                  <tr><th className="py-2 pr-3">Cycle</th><th className="py-2 pr-3">Weightage</th><th className="py-2 pr-3">Slabs</th><th className="py-2 pr-3">Appraisals</th><th className="py-2 pr-3">Phase</th><th className="py-2" /></tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {view.cycles.map((c) => {
                    const total = Object.values(c.appraisals ?? {}).reduce((s, n) => s + n, 0);
                    const next = NEXT_PHASE[c.status];
                    return (
                      <tr key={c.id}>
                        <td className="py-2 pr-3"><p className="font-medium text-slate-800">{c.name}</p><p className="text-xs text-slate-500">{fmtDate(c.periodFrom)} to {fmtDate(c.periodTo)}</p></td>
                        <td className="py-2 pr-3 text-xs text-slate-600">{c.weightage.map((w) => `${w.label} ${w.weight}%`).join(", ")}</td>
                        <td className="py-2 pr-3 text-xs text-slate-600">{c.slabs.map((s) => `${s.label} ${s.min}-${s.max}${s.incrementPercent != null ? ` (${s.incrementPercent}%)` : ""}`).join(", ")}</td>
                        <td className="py-2 pr-3">{total}{c.appraisals?.APPROVED ? <span className="text-xs text-slate-500"> · {c.appraisals.APPROVED} final</span> : null}</td>
                        <td className="py-2 pr-3"><Badge tone={CYCLE_TONE[c.status] ?? "slate"}>{CYCLE_LABEL[c.status] ?? c.status}</Badge></td>
                        <td className="py-2 text-right">
                          <div className="flex flex-wrap justify-end gap-1">
                            {view.viewer.canManage && c.status !== "CLOSED" && <button className="btn-secondary" onClick={() => { setForm(formOf(c)); setFormError(null); }}><Pencil size={14} /> Edit</button>}
                            {view.viewer.canManage && c.status === "DRAFT" && !total && <button className="btn-secondary" disabled={busy} onClick={() => remove(c)} aria-label="Delete cycle"><Trash2 size={14} /></button>}
                            {view.viewer.canManage && next && <button className="btn-secondary" disabled={busy} onClick={() => setPhase(c)}>{next.label}</button>}
                            <Link href={`/performance/cycles/${encodeURIComponent(c.id)}`} className="btn-primary">Calibration grid <ChevronRight size={14} /></Link>
                          </div>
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

      <Modal wide open={!!form} onClose={() => !busy && setForm(null)} title={form?.id ? "Edit cycle" : "New appraisal cycle"}>
        {form && (
          <div className="space-y-4 text-sm text-slate-600">
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Name"><input className="input" maxLength={80} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
              <Field label="Period from"><input className="input" type="date" value={form.periodFrom} onChange={(e) => setForm({ ...form, periodFrom: e.target.value })} /></Field>
              <Field label="Period to"><input className="input" type="date" value={form.periodTo} onChange={(e) => setForm({ ...form, periodTo: e.target.value })} /></Field>
              <Field label="Self review due (optional)" hint="After this date a manager may review without a self review"><input className="input" type="date" value={form.selfReviewDue} onChange={(e) => setForm({ ...form, selfReviewDue: e.target.value })} /></Field>
              <Field label="Manager review due (optional)"><input className="input" type="date" value={form.managerReviewDue} onChange={(e) => setForm({ ...form, managerReviewDue: e.target.value })} /></Field>
            </div>
            {locked && <p className="rounded-lg bg-amber-50 px-3 py-2 text-amber-800">Reviews have started: weightage and slabs are locked.</p>}

            <fieldset disabled={locked} className="space-y-2">
              <legend className="text-xs font-semibold text-slate-700">Weightage (total {weightTotal}; must be 100)</legend>
              <p className="text-xs text-slate-500">Goals are scored from the goal sheet; every other component is scored 0-100 by the reviewer. Use a custom key (lowercase) for anything else.</p>
              {form.weights.map((w, index) => (
                <div key={index} className="flex flex-wrap items-center gap-2">
                  <input className="input w-48" list="perf-components" placeholder="component key" value={w.key} onChange={(e) => setWeight(index, { key: e.target.value.toLowerCase() })} />
                  <input className="input w-28" type="number" min={0} max={100} step="0.01" placeholder="weight %" value={w.weight} onChange={(e) => setWeight(index, { weight: e.target.value })} />
                  <button className="btn-secondary" aria-label="Remove component" onClick={() => setForm({ ...form, weights: form.weights.filter((_, i) => i !== index) })}><Trash2 size={14} /></button>
                </div>
              ))}
              <datalist id="perf-components">{Object.keys(KNOWN_COMPONENTS).map((key) => <option key={key} value={key}>{KNOWN_COMPONENTS[key]}</option>)}</datalist>
              <button className="btn-secondary" disabled={form.weights.length >= 10} onClick={() => setForm({ ...form, weights: [...form.weights, { key: "", weight: "" }] })}><Plus size={14} /> Add component</button>
            </fieldset>

            <fieldset disabled={locked} className="space-y-2">
              <legend className="text-xs font-semibold text-slate-700">Rating slabs (0-100, each starts where the previous ends)</legend>
              <div className="hidden grid-cols-[80px_80px_1fr_80px_110px_auto] gap-2 text-[11px] text-slate-400 sm:grid"><span>From</span><span>Below</span><span>Label</span><span>Rating</span><span>Increment %</span><span /></div>
              {form.slabs.map((s, index) => (
                <div key={index} className="grid grid-cols-2 gap-2 sm:grid-cols-[80px_80px_1fr_80px_110px_auto]">
                  <input className="input" type="number" min={0} max={100} step="0.01" aria-label="From" value={s.min} onChange={(e) => setSlab(index, { min: e.target.value })} />
                  <input className="input" type="number" min={0} max={100} step="0.01" aria-label="Below" value={s.max} onChange={(e) => setSlab(index, { max: e.target.value })} />
                  <input className="input" maxLength={60} placeholder="Label" value={s.label} onChange={(e) => setSlab(index, { label: e.target.value })} />
                  <input className="input" type="number" min={0} step="0.01" aria-label="Rating" value={s.rating} onChange={(e) => setSlab(index, { rating: e.target.value })} />
                  <input className="input" type="number" min={0} step="0.01" aria-label="Increment percent" value={s.incrementPercent} onChange={(e) => setSlab(index, { incrementPercent: e.target.value })} />
                  <button className="btn-secondary" aria-label="Remove slab" onClick={() => setForm({ ...form, slabs: form.slabs.filter((_, i) => i !== index) })}><Trash2 size={14} /></button>
                </div>
              ))}
              <button className="btn-secondary" disabled={form.slabs.length >= 12} onClick={() => setForm({ ...form, slabs: [...form.slabs, { min: form.slabs.at(-1)?.max ?? "", max: "", label: "", rating: String(form.slabs.length + 1), incrementPercent: "" }] })}><Plus size={14} /> Add slab</button>
            </fieldset>

            {(problem || formError) && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{formError ?? problem}</p>}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" disabled={busy} onClick={() => setForm(null)}>Cancel</button>
              <button className="btn-primary" disabled={busy || !!problem || form.name.trim().length < 2 || !form.periodFrom || !form.periodTo} onClick={save}>{busy ? "Saving..." : "Save"}</button>
            </div>
          </div>
        )}
      </Modal>

      <Modal open={!!phase} onClose={() => !busy && setPhase(null)} title={phase ? `${NEXT_PHASE[phase.status]?.label ?? ""}: ${phase.name}` : ""}>
        {phase && (
          <div className="space-y-3 text-sm text-slate-600">
            <p>{NEXT_PHASE[phase.status]?.hint}</p>
            {closing && closing.unfinished > 0 && (
              <div role="alert" className="space-y-2 rounded-lg bg-amber-50 px-3 py-2 text-amber-800">
                <p>
                  <b>{closing.unfinished} of {closing.total}</b> appraisal{closing.total === 1 ? " is" : "s are"} not finished (no approved final score).
                  After closing, they cannot be reviewed, calibrated or given an increment in this cycle.
                </p>
                <label className="flex items-start gap-2">
                  <input type="checkbox" className="mt-0.5" checked={closeAck} onChange={(e) => setCloseAck(e.target.checked)} />
                  <span>Close the cycle anyway</span>
                </label>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button className="btn-secondary" disabled={busy} onClick={() => setPhase(null)}>Back</button>
              <button className="btn-primary" disabled={busy || (!!closing && closing.unfinished > 0 && !closeAck)} onClick={() => movePhase(phase)}>Confirm</button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
