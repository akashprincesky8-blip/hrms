"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { ArrowLeft, Check, CornerUpLeft, Plus, Save, Send, Trash2 } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { computeScore, slabFor, type ScoreResult } from "@/lib/performance";
import { APPRAISAL_TONE, CYCLE_LABEL, type SlabRow, type WeightRow } from "../_lib/ui";

interface Goal { id: string; title: string; kra: string | null; target: string | null; weightage: number; dueDate: string | null; status: string; selfScore: number | null; managerScore: number | null }
interface Review { components: Record<string, number>; score: number | null; working: string[]; rating: number | null; savedAt: string; comments?: string | null }
interface Detail {
  appraisal: { id: string; status: string; statusLabel: string; submittedAt: string | null; reviewedAt: string | null; approvalRequestId: string | null; goalsNote: string | null; strengths: string | null; improvements: string | null };
  cycle: { id: string; name: string; status: string; periodFrom: string; periodTo: string; selfReviewDue: string | null; managerReviewDue: string | null; weightage: WeightRow[]; slabs: SlabRow[] };
  employee: { id: string; employeeCode: string; name: string; designation: string | null; department: string | null; manager: string | null };
  components: WeightRow[];
  goals: Goal[];
  self: Review | null;
  manager: Review | null;
  final: {
    score: number; label: string; rating: number;
    computedScore?: number | null; scoreOverridden?: boolean; scoreReason?: string | null; slabIncrementPct?: number; incrementPct?: number | null;
    incrementOverridden?: boolean; incrementReason?: string | null; effectiveFrom?: string | null; rejectionNote?: string | null;
  } | null;
  increment: { id: string; status: string; effectiveFrom: string } | null;
  viewer: { isSelf: boolean; review: boolean; calibrate: boolean; can: Record<"editGoals" | "submitGoals" | "approveGoals" | "returnGoals" | "selfReview" | "managerReview" | "calibrate" | "submit", boolean> };
}
type DraftGoal = { id: string | null; title: string; kra: string; target: string; weightage: string; dueDate: string };

const toNum = (value: string) => (value.trim() === "" ? null : Number(value));
const scoreText = (value: number | null | undefined) => (value == null ? "" : String(value));

function nextMonth(): string {
  const now = new Date();
  const d = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function Working({ result }: { result: Pick<ScoreResult, "working"> | null }) {
  if (!result) return null;
  return (
    <ul className="space-y-0.5 rounded-lg bg-slate-50 px-3 py-2 font-mono text-xs text-slate-600">
      {result.working.map((line) => <li key={line}>{line}</li>)}
    </ul>
  );
}

export default function AppraisalPage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [goals, setGoals] = useState<DraftGoal[]>([]);
  const [selfScores, setSelfScores] = useState<Record<string, string>>({});
  const [selfComponents, setSelfComponents] = useState<Record<string, string>>({});
  const [selfComments, setSelfComments] = useState("");
  const [mgrScores, setMgrScores] = useState<Record<string, string>>({});
  const [mgrComponents, setMgrComponents] = useState<Record<string, string>>({});
  const [strengths, setStrengths] = useState("");
  const [improvements, setImprovements] = useState("");
  const [returning, setReturning] = useState(false);
  const [note, setNote] = useState("");

  const load = useCallback(async () => {
    try {
      const d = await api<Detail>(`/api/performance/appraisals/${encodeURIComponent(id)}`);
      setData(d);
      setError(null);
      setGoals(d.goals.map((g) => ({ id: g.id, title: g.title, kra: g.kra ?? "", target: g.target ?? "", weightage: String(g.weightage), dueDate: g.dueDate ?? "" })));
      setSelfScores(Object.fromEntries(d.goals.map((g) => [g.id, scoreText(g.selfScore)])));
      setSelfComponents(Object.fromEntries(d.components.map((c) => [c.key, scoreText(d.self?.components[c.key])])));
      setSelfComments(d.self?.comments ?? "");
      setMgrScores(Object.fromEntries(d.goals.map((g) => [g.id, scoreText(g.managerScore)])));
      setMgrComponents(Object.fromEntries(d.components.map((c) => [c.key, scoreText(d.manager?.components[c.key])])));
      setStrengths(d.appraisal.strengths ?? "");
      setImprovements(d.appraisal.improvements ?? "");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [id]);

  useEffect(() => { void load(); }, [load]);

  const weightage = useMemo(() => Object.fromEntries((data?.cycle.weightage ?? []).map((w) => [w.key, w.weight])), [data]);
  const preview = useCallback((scores: Record<string, string>, components: Record<string, string>): ScoreResult | null => {
    if (!data) return null;
    try {
      return computeScore({
        weightage,
        goals: data.goals.map((g) => ({ id: g.id, title: g.title, weightage: g.weightage, score: toNum(scores[g.id] ?? "") })),
        components: Object.fromEntries(Object.entries(components).map(([k, v]) => [k, toNum(v)])),
      });
    } catch {
      return null;
    }
  }, [data, weightage]);
  const selfPreview = useMemo(() => preview(selfScores, selfComponents), [preview, selfScores, selfComponents]);
  const mgrPreview = useMemo(() => preview(mgrScores, mgrComponents), [preview, mgrScores, mgrComponents]);

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(true);
    try {
      await fn();
      toast.success(label);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    }
    setBusy(false);
  }

  const saveGoals = () => run("Goals saved", () => api("/api/performance/goals", {
    method: "PUT",
    body: JSON.stringify({ appraisalId: id, goals: goals.map((g) => ({ id: g.id, title: g.title.trim(), kra: g.kra.trim() || null, target: g.target.trim() || null, weightage: Number(g.weightage) || 0, dueDate: g.dueDate || null })) }),
  }));
  const goalAction = (action: "submit" | "approve" | "return", done: string) => run(done, () => post("/api/performance/goals", { appraisalId: id, action, note: action === "return" ? note.trim() : null }));
  const selfReview = (submit: boolean) => run(submit ? "Self review submitted" : "Draft saved", () => post(`/api/performance/appraisals/${encodeURIComponent(id)}`, {
    action: "self-review", submit, comments: selfComments.trim() || null,
    goals: Object.entries(selfScores).map(([goalId, v]) => ({ id: goalId, score: toNum(v) })),
    components: Object.fromEntries(Object.entries(selfComponents).map(([k, v]) => [k, toNum(v)])),
  }));
  const managerReview = (submit: boolean) => run(submit ? "Review submitted for calibration" : "Draft saved", () => post(`/api/performance/appraisals/${encodeURIComponent(id)}`, {
    action: "manager-review", submit, strengths: strengths.trim() || null, improvements: improvements.trim() || null,
    goals: Object.entries(mgrScores).map(([goalId, v]) => ({ id: goalId, score: toNum(v) })),
    components: Object.fromEntries(Object.entries(mgrComponents).map(([k, v]) => [k, toNum(v)])),
  }));

  if (error) return <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>;
  if (!data) return <Spinner />;
  const { can } = data.viewer;
  const goalTotal = goals.reduce((sum, g) => sum + (Number(g.weightage) || 0), 0);
  const savedTotal = data.goals.reduce((sum, g) => sum + g.weightage, 0);
  const goalsDirty = JSON.stringify(goals) !== JSON.stringify(data.goals.map((g) => ({ id: g.id, title: g.title, kra: g.kra ?? "", target: g.target ?? "", weightage: String(g.weightage), dueDate: g.dueDate ?? "" })));
  const showSelfScores = data.goals.some((g) => g.selfScore != null);
  const showMgrScores = data.goals.some((g) => g.managerScore != null);

  return (
    <div className="space-y-4">
      <Link href="/performance" className="inline-flex items-center gap-1 text-sm text-brand-700 hover:underline"><ArrowLeft size={14} /> Performance</Link>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">{data.employee.name} <span className="text-sm font-normal text-slate-400">{data.employee.employeeCode}</span></h1>
          <p className="text-sm text-slate-500">
            {data.cycle.name} · {fmtDate(data.cycle.periodFrom)} to {fmtDate(data.cycle.periodTo)}
            {data.employee.designation ? ` · ${data.employee.designation}` : ""}{data.employee.manager ? ` · Reports to ${data.employee.manager}` : ""}
          </p>
        </div>
        <div className="flex items-center gap-2">
          <Badge tone="slate">Cycle: {CYCLE_LABEL[data.cycle.status] ?? data.cycle.status}</Badge>
          <Badge tone={APPRAISAL_TONE[data.appraisal.status] ?? "slate"}>{data.appraisal.statusLabel}</Badge>
        </div>
      </div>

      <Card title="How this appraisal is scored" subtitle="Scores are 0-100; the weighted total falls in a rating slab set by HR for this cycle">
        <div className="grid gap-4 md:grid-cols-2">
          <div>
            <p className="mb-1 text-xs font-medium text-slate-500">Weightage</p>
            <div className="flex flex-wrap gap-1">{data.cycle.weightage.map((w) => <Badge key={w.key} tone="blue">{w.label} {w.weight}%</Badge>)}</div>
          </div>
          <div>
            <p className="mb-1 text-xs font-medium text-slate-500">Rating slabs</p>
            <div className="flex flex-wrap gap-1">
              {data.cycle.slabs.map((s) => <Badge key={s.label} tone="slate">{s.label} ({s.min}-{s.max}){s.incrementPercent != null ? ` · ${s.incrementPercent}%` : ""}</Badge>)}
            </div>
          </div>
        </div>
        {(data.cycle.selfReviewDue || data.cycle.managerReviewDue) && (
          <p className="mt-3 text-xs text-slate-500">
            {data.cycle.selfReviewDue && <>Self review due {fmtDate(data.cycle.selfReviewDue)}. </>}
            {data.cycle.managerReviewDue && <>Manager review due {fmtDate(data.cycle.managerReviewDue)}.</>}
          </p>
        )}
      </Card>

      {data.appraisal.goalsNote && data.appraisal.status === "GOAL_SETTING" && (
        <p className="rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-800">Goal sheet returned: {data.appraisal.goalsNote}</p>
      )}

      <Card
        title="Goals"
        subtitle={can.editGoals ? `Weightages must total 100 (now ${goalTotal})` : `${data.goals.length} goals · total weightage ${savedTotal}`}
        action={
          <div className="flex flex-wrap gap-1">
            {can.submitGoals && <button className="btn-primary" disabled={busy || goalsDirty} title={goalsDirty ? "Save the goals first" : undefined} onClick={() => goalAction("submit", "Goals sent for approval")}><Send size={14} /> Submit goals</button>}
            {can.returnGoals && <button className="btn-secondary" disabled={busy} onClick={() => { setNote(""); setReturning(true); }}><CornerUpLeft size={14} /> Return</button>}
            {can.approveGoals && <button className="btn-primary" disabled={busy || goalsDirty} title={goalsDirty ? "Save the goals first" : undefined} onClick={() => goalAction("approve", "Goal sheet approved")}><Check size={14} /> Approve goals</button>}
          </div>
        }
      >
        {can.editGoals ? (
          <div className="space-y-2">
            {goals.map((g, index) => (
              <div key={g.id ?? `new-${index}`} className="grid gap-2 rounded-lg border border-slate-100 p-2 md:grid-cols-[2fr_1fr_2fr_90px_140px_auto]">
                <input className="input" placeholder="Goal" value={g.title} maxLength={200} onChange={(e) => setGoals(goals.map((x, i) => (i === index ? { ...x, title: e.target.value } : x)))} />
                <input className="input" placeholder="KRA" value={g.kra} maxLength={200} onChange={(e) => setGoals(goals.map((x, i) => (i === index ? { ...x, kra: e.target.value } : x)))} />
                <input className="input" placeholder="Target / measure" value={g.target} maxLength={1000} onChange={(e) => setGoals(goals.map((x, i) => (i === index ? { ...x, target: e.target.value } : x)))} />
                <input className="input" type="number" min={1} max={100} step={1} aria-label="Weightage" value={g.weightage} onChange={(e) => setGoals(goals.map((x, i) => (i === index ? { ...x, weightage: e.target.value } : x)))} />
                <input className="input" type="date" aria-label="Due date" value={g.dueDate} onChange={(e) => setGoals(goals.map((x, i) => (i === index ? { ...x, dueDate: e.target.value } : x)))} />
                <button className="btn-secondary" aria-label="Remove goal" onClick={() => setGoals(goals.filter((_, i) => i !== index))}><Trash2 size={14} /></button>
              </div>
            ))}
            <div className="flex justify-between gap-2">
              <button className="btn-secondary" disabled={goals.length >= 20} onClick={() => setGoals([...goals, { id: null, title: "", kra: "", target: "", weightage: "", dueDate: "" }])}><Plus size={14} /> Add goal</button>
              <button className="btn-primary" disabled={busy || !goalsDirty || goals.some((g) => g.title.trim().length < 2)} onClick={saveGoals}><Save size={14} /> Save goals</button>
            </div>
          </div>
        ) : data.goals.length === 0 ? (
          <p className="text-sm text-slate-500">No goals yet.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="text-xs text-slate-500">
                <tr>
                  <th className="py-2 pr-3">Goal</th><th className="py-2 pr-3">Target</th><th className="py-2 pr-3">Weightage</th><th className="py-2 pr-3">Due</th>
                  {showSelfScores && <th className="py-2 pr-3">Self</th>}{showMgrScores && <th className="py-2 pr-3">Manager</th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {data.goals.map((g) => (
                  <tr key={g.id}>
                    <td className="py-2 pr-3"><p className="font-medium text-slate-800">{g.title}</p>{g.kra && <p className="text-xs text-slate-500">{g.kra}</p>}</td>
                    <td className="py-2 pr-3 text-slate-600">{g.target ?? "-"}</td>
                    <td className="py-2 pr-3">{g.weightage}%</td>
                    <td className="py-2 pr-3">{g.dueDate ? fmtDate(g.dueDate) : "-"}</td>
                    {showSelfScores && <td className="py-2 pr-3">{g.selfScore ?? "-"}</td>}
                    {showMgrScores && <td className="py-2 pr-3">{g.managerScore ?? "-"}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {(can.selfReview || data.self) && (
        <Card title="Self review" subtitle={data.appraisal.submittedAt ? `Submitted ${fmtDate(data.appraisal.submittedAt)}` : "Score each goal from 0 to 100"}>
          {can.selfReview ? (
            <div className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-2">
                {data.goals.map((g) => (
                  <Field key={g.id} label={`${g.title} (${g.weightage}%)`}>
                    <input className="input" type="number" min={0} max={100} step="0.5" value={selfScores[g.id] ?? ""} onChange={(e) => setSelfScores({ ...selfScores, [g.id]: e.target.value })} />
                  </Field>
                ))}
                {data.components.map((c) => (
                  <Field key={c.key} label={`${c.label} (${c.weight}%, optional)`}>
                    <input className="input" type="number" min={0} max={100} step="0.5" value={selfComponents[c.key] ?? ""} onChange={(e) => setSelfComponents({ ...selfComponents, [c.key]: e.target.value })} />
                  </Field>
                ))}
              </div>
              <Field label="Comments"><textarea className="input min-h-[70px]" maxLength={2000} value={selfComments} onChange={(e) => setSelfComments(e.target.value)} /></Field>
              <Working result={selfPreview} />
              <div className="flex justify-end gap-2">
                <button className="btn-secondary" disabled={busy} onClick={() => selfReview(false)}><Save size={14} /> Save draft</button>
                <button className="btn-primary" disabled={busy} onClick={() => selfReview(true)}><Send size={14} /> Submit self review</button>
              </div>
            </div>
          ) : data.self && (
            <div className="space-y-2 text-sm">
              <p>Self score: <span className="font-semibold text-slate-800">{data.self.score ?? "incomplete"}</span>{data.self.score != null && slabFor(data.self.score, data.cycle.slabs) ? ` (${slabFor(data.self.score, data.cycle.slabs)!.label})` : ""}</p>
              <Working result={data.self} />
              {data.self.comments && <p className="whitespace-pre-line text-slate-600">{data.self.comments}</p>}
            </div>
          )}
        </Card>
      )}

      {(can.managerReview || data.manager) && (
        <Card title="Manager review" subtitle={data.appraisal.reviewedAt ? `Reviewed ${fmtDate(data.appraisal.reviewedAt)}` : "Score every goal and component to submit"}>
          {can.managerReview ? (
            <div className="space-y-3">
              <div className="grid gap-2 sm:grid-cols-2">
                {data.goals.map((g) => (
                  <Field key={g.id} label={`${g.title} (${g.weightage}%)`} hint={g.selfScore != null ? `Self: ${g.selfScore}` : undefined}>
                    <input className="input" type="number" min={0} max={100} step="0.5" value={mgrScores[g.id] ?? ""} onChange={(e) => setMgrScores({ ...mgrScores, [g.id]: e.target.value })} />
                  </Field>
                ))}
                {data.components.map((c) => (
                  <Field key={c.key} label={`${c.label} (${c.weight}%)`} hint={data.self?.components[c.key] != null ? `Self: ${data.self.components[c.key]}` : undefined}>
                    <input className="input" type="number" min={0} max={100} step="0.5" value={mgrComponents[c.key] ?? ""} onChange={(e) => setMgrComponents({ ...mgrComponents, [c.key]: e.target.value })} />
                  </Field>
                ))}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <Field label="Strengths"><textarea className="input min-h-[70px]" maxLength={2000} value={strengths} onChange={(e) => setStrengths(e.target.value)} /></Field>
                <Field label="Areas to improve"><textarea className="input min-h-[70px]" maxLength={2000} value={improvements} onChange={(e) => setImprovements(e.target.value)} /></Field>
              </div>
              <Working result={mgrPreview} />
              {mgrPreview?.score != null && <p className="text-sm">Rating: <span className="font-semibold">{slabFor(mgrPreview.score, data.cycle.slabs)?.label ?? "-"}</span></p>}
              <div className="flex justify-end gap-2">
                <button className="btn-secondary" disabled={busy} onClick={() => managerReview(false)}><Save size={14} /> Save draft</button>
                <button className="btn-primary" disabled={busy || !mgrPreview?.complete} onClick={() => managerReview(true)}><Send size={14} /> Submit review</button>
              </div>
            </div>
          ) : data.manager && (
            <div className="space-y-2 text-sm">
              <p>Manager score: <span className="font-semibold text-slate-800">{data.manager.score ?? "incomplete"}</span>{data.manager.score != null && slabFor(data.manager.score, data.cycle.slabs) ? ` (${slabFor(data.manager.score, data.cycle.slabs)!.label})` : ""}</p>
              <Working result={data.manager} />
              {data.appraisal.strengths && <p><span className="text-xs font-medium text-slate-500">Strengths: </span>{data.appraisal.strengths}</p>}
              {data.appraisal.improvements && <p><span className="text-xs font-medium text-slate-500">To improve: </span>{data.appraisal.improvements}</p>}
            </div>
          )}
        </Card>
      )}

      {(data.final || can.calibrate) && <FinalCard key={JSON.stringify(data.final)} data={data} busy={busy} run={run} />}

      <Modal open={returning} onClose={() => !busy && setReturning(false)} title="Return the goal sheet">
        <div className="space-y-3 text-sm text-slate-600">
          <Field label="What should change (at least 5 characters)"><textarea className="input min-h-[80px]" maxLength={1000} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" disabled={busy} onClick={() => setReturning(false)}>Back</button>
            <button className="btn-primary" disabled={busy || note.trim().length < 5} onClick={async () => { await goalAction("return", "Goal sheet returned"); setReturning(false); }}>Return</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function FinalCard({ data, busy, run }: { data: Detail; busy: boolean; run: (label: string, fn: () => Promise<unknown>) => Promise<void> }) {
  const { can } = data.viewer;
  const final = data.final;
  const computed = data.manager?.score ?? null;
  const [score, setScore] = useState(final?.scoreOverridden ? String(final.score) : "");
  const [scoreReason, setScoreReason] = useState(final?.scoreReason ?? "");
  const [pct, setPct] = useState(final?.incrementOverridden && final.incrementPct != null ? String(final.incrementPct) : "");
  const [pctReason, setPctReason] = useState(final?.incrementReason ?? "");
  const [month, setMonth] = useState(final?.effectiveFrom ? final.effectiveFrom.slice(0, 7) : nextMonth());
  const [withIncrement, setWithIncrement] = useState(final ? !!final.effectiveFrom : true);

  const finalScore = score.trim() ? Number(score) : computed;
  const slab = slabFor(finalScore, data.cycle.slabs);
  const slabPct = slab?.incrementPercent ?? null;
  const shownPct = pct.trim() ? Number(pct) : slabPct;
  const url = `/api/performance/appraisals/${encodeURIComponent(data.appraisal.id)}`;
  const calibrate = () => run("Calibration saved", () => post(url, {
    action: "calibrate",
    score: score.trim() ? Number(score) : null, scoreReason: scoreReason.trim() || null,
    incrementPct: pct.trim() ? Number(pct) : null, incrementReason: pctReason.trim() || null,
    effectiveFrom: withIncrement && month ? `${month}-01` : null,
  }));

  return (
    <Card title="Final rating" subtitle={can.calibrate ? "HR calibration: adjust the score or increment only with a reason" : undefined}
      action={can.submit ? <button className="btn-primary" disabled={busy} onClick={() => run("Sent for approval", () => post(url, { action: "submit" }))}><Send size={14} /> Submit for approval</button> : undefined}>
      {final?.rejectionNote && data.appraisal.status === "CALIBRATION" && <p className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">Returned by the approver: {final.rejectionNote}</p>}
      {final && (
        <div className="mb-3 flex flex-wrap items-center gap-3 text-sm">
          <span className="text-2xl font-bold text-slate-800">{final.score}</span>
          <Badge tone="green">{final.label}</Badge>
          <span className="text-slate-500">Rating {final.rating}</span>
          {final.scoreOverridden && <span className="text-xs text-amber-700">Calibrated from {final.computedScore}: {final.scoreReason}</span>}
          {final.incrementPct != null && <span className="text-slate-600">Recommended increment {final.incrementPct}%{final.incrementOverridden ? ` (slab ${final.slabIncrementPct}%: ${final.incrementReason})` : ""}{final.effectiveFrom ? ` from ${fmtDate(final.effectiveFrom)}` : " (no increment proposed)"}</span>}
          {data.appraisal.approvalRequestId && <Link href={`/approvals?id=${encodeURIComponent(data.appraisal.approvalRequestId)}`} className="text-xs font-medium text-brand-700 hover:underline">Open approval</Link>}
          {data.increment && <Link href="/payroll/increments" className="text-xs font-medium text-brand-700 hover:underline">Increment proposal: {data.increment.status.toLowerCase()}</Link>}
        </div>
      )}
      {can.calibrate && (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label={`Final score (manager's: ${computed ?? "-"})`} hint="Leave empty to keep the manager's score">
              <input className="input" type="number" min={0} max={100} step="0.01" value={score} onChange={(e) => setScore(e.target.value)} />
            </Field>
            <Field label="Reason for changing the score"><input className="input" maxLength={1000} value={scoreReason} disabled={!score.trim()} onChange={(e) => setScoreReason(e.target.value)} /></Field>
            <Field label={`Increment percent (slab: ${slabPct ?? "-"}%)`} hint="Leave empty to use the slab's percent">
              <input className="input" type="number" min={0} step="0.01" value={pct} onChange={(e) => setPct(e.target.value)} />
            </Field>
            <Field label="Reason for changing the increment"><input className="input" maxLength={1000} value={pctReason} disabled={!pct.trim()} onChange={(e) => setPctReason(e.target.value)} /></Field>
          </div>
          <div className="flex flex-wrap items-end gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={withIncrement} onChange={(e) => setWithIncrement(e.target.checked)} /> Propose the increment on approval
            </label>
            {withIncrement && (
              <Field label="Effective from (month)" hint="The increment goes through its own approval">
                <input className="input" type="month" value={month} onChange={(e) => e.target.value && setMonth(e.target.value)} />
              </Field>
            )}
          </div>
          <p className="text-sm text-slate-600">Result: <span className="font-semibold">{finalScore ?? "-"}</span> · {slab?.label ?? "no slab"} · increment {shownPct ?? "-"}%</p>
          <div className="flex justify-end"><button className="btn-primary" disabled={busy || finalScore == null} onClick={calibrate}><Save size={14} /> Save calibration</button></div>
        </div>
      )}
    </Card>
  );
}
