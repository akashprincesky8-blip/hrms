"use client";

import { useEffect, useState } from "react";
import { Lock, LockOpen, Plus, Users } from "lucide-react";
import { api, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { ErrorNote, Pills, STAGE_TONE, useLoad } from "./shared";

interface Opening {
  id: string; title: string; description: string | null; openings: number; isOpen: boolean; closesOn: string | null; postedAt: string;
  department: string | null; designation: string | null; location: string | null;
  requisition: { id: string; title: string; status: string; headcount: number; filledCount: number } | null;
  stages: Record<string, number>; candidates: number;
}
interface OpeningsView { openings: Opening[]; requisitions: { id: string; title: string; location: string | null; free: number }[]; viewer: { canManage: boolean } }

const STATES = [["open", "Open"], ["closed", "Closed"], ["all", "All"]] as const;
const PIPELINE = ["APPLIED", "SCREENING", "INTERVIEW", "OFFER", "HIRED", "REJECTED"] as const;
const fetcher = (url: string) => api<OpeningsView>(url);

export function OpeningsTab({ createFor, onCreated, onViewCandidates }: { createFor: string | null; onCreated: () => void; onViewCandidates: (openingId: string) => void }) {
  const [state, setState] = useState<(typeof STATES)[number][0]>("open");
  const { data, error, loading, reload } = useLoad(`/api/recruitment/openings?state=${state}`, fetcher);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState({ requisitionId: "", title: "", description: "", openings: "1", closesOn: "" });
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!createFor) return;
    setForm({ requisitionId: createFor, title: "", description: "", openings: "1", closesOn: "" });
    setFormError(null);
    setCreating(true);
  }, [createFor]);

  const chosen = data?.requisitions.find((r) => r.id === form.requisitionId) ?? null;

  async function create() {
    setBusy(true);
    setFormError(null);
    try {
      await post("/api/recruitment/openings", {
        requisitionId: form.requisitionId, title: form.title.trim() || null, description: form.description.trim() || null,
        openings: Number(form.openings), closesOn: form.closesOn || null,
      });
      toast.success("Opening created");
      setCreating(false);
      onCreated();
      await reload();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Could not create the opening");
    }
    setBusy(false);
  }

  async function toggle(row: Opening) {
    try {
      await patch("/api/recruitment/openings", { id: row.id, action: row.isOpen ? "close" : "reopen" });
      toast.success(row.isOpen ? "Opening closed" : "Opening reopened");
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Action failed");
    }
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Pills label="Opening state" value={state} onChange={setState} options={STATES} />
        {data?.viewer.canManage && (
          <button className="btn-primary" disabled={!data.requisitions.length} title={data.requisitions.length ? undefined : "No approved requisition has free positions"}
            onClick={() => { setForm({ requisitionId: data.requisitions[0]?.id ?? "", title: "", description: "", openings: "1", closesOn: "" }); setFormError(null); setCreating(true); }}>
            <Plus size={15} /> New opening
          </button>
        )}
      </div>
      <ErrorNote message={error} />
      {loading && !data && <Spinner />}
      {data && (
        <Card title="Openings" subtitle="Each opening belongs to an approved requisition">
          {data.openings.length === 0 ? <EmptyState title="No openings here" hint={data.viewer.canManage ? "Open a position from an approved requisition" : undefined} /> : (
            <div className="grid gap-3 md:grid-cols-2">
              {data.openings.map((row) => (
                <div key={row.id} className="rounded-xl border border-slate-200 p-3">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <p className="font-medium text-slate-800">{row.title}</p>
                      <p className="text-xs text-slate-500">{[row.location, row.department, row.designation].filter(Boolean).join(" · ") || "—"}</p>
                      <p className="text-[11px] text-slate-400">
                        {row.openings} position{row.openings === 1 ? "" : "s"} · posted {fmtDate(row.postedAt)}{row.closesOn ? ` · closes ${fmtDate(row.closesOn)}` : ""}
                      </p>
                      {row.requisition && <p className="text-[11px] text-slate-400">Requisition: {row.requisition.title} ({row.requisition.filledCount}/{row.requisition.headcount} filled)</p>}
                    </div>
                    <Badge tone={row.isOpen ? "green" : "slate"}>{row.isOpen ? "Open" : "Closed"}</Badge>
                  </div>
                  <div className="mt-2 flex flex-wrap gap-1">
                    {PIPELINE.map((stage) => row.stages[stage] ? <Badge key={stage} tone={STAGE_TONE[stage]}>{stage.charAt(0) + stage.slice(1).toLowerCase()} {row.stages[stage]}</Badge> : null)}
                    {row.candidates === 0 && <span className="text-xs text-slate-400">No candidates yet</span>}
                  </div>
                  <div className="mt-2 flex flex-wrap justify-end gap-1">
                    <button className="btn-secondary" onClick={() => onViewCandidates(row.id)}><Users size={14} /> Candidates</button>
                    {data.viewer.canManage && <button className="btn-secondary" onClick={() => toggle(row)}>{row.isOpen ? <><Lock size={14} /> Close</> : <><LockOpen size={14} /> Reopen</>}</button>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <Modal open={creating} onClose={() => !busy && setCreating(false)} title="New opening">
        <div className="space-y-3 text-sm text-slate-600">
          <Field label="Approved requisition">
            <select className="input" value={form.requisitionId} onChange={(e) => setForm({ ...form, requisitionId: e.target.value })}>
              <option value="">Choose…</option>
              {data?.requisitions.map((r) => <option key={r.id} value={r.id}>{r.title}{r.location ? ` · ${r.location}` : ""} ({r.free} free)</option>)}
            </select>
          </Field>
          <Field label="Title (optional)" hint="Defaults to the requisition's title"><input className="input" value={form.title} maxLength={120} onChange={(e) => setForm({ ...form, title: e.target.value })} /></Field>
          <Field label="Description (optional)"><textarea className="input min-h-[70px]" value={form.description} maxLength={4000} onChange={(e) => setForm({ ...form, description: e.target.value })} /></Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Positions" hint={chosen ? `At most ${chosen.free}` : undefined}><input className="input" type="number" min={1} max={chosen?.free ?? 500} value={form.openings} onChange={(e) => setForm({ ...form, openings: e.target.value })} /></Field>
            <Field label="Closes on (optional)"><input className="input" type="date" value={form.closesOn} onChange={(e) => setForm({ ...form, closesOn: e.target.value })} /></Field>
          </div>
          <ErrorNote message={formError} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setCreating(false)} disabled={busy}>Cancel</button>
            <button className="btn-primary" onClick={create} disabled={busy || !form.requisitionId || !(Number(form.openings) >= 1)}>{busy ? "Saving..." : "Create opening"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
