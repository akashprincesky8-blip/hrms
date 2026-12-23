"use client";

import { useState } from "react";
import { CalendarClock, X } from "lucide-react";
import { api, patch } from "@/lib/client";
import { Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { InterviewCard } from "./candidates";
import { ErrorNote, Pills, localDateTime, useLoad } from "./shared";

interface Row {
  id: string; round: number; mode: string; scheduledAt: string; rating: number | null; feedback: string | null; result: string;
  interviewerUserId: string | null; interviewer: string | null; mine: boolean;
  application: { id: string; candidateName: string; stage: string; opening: { id: string; title: string } };
  canFeedback: boolean; canReschedule: boolean;
}
interface View { interviews: Row[]; interviewers: { id: string; name: string; role: string }[]; viewer: { canManage: boolean; canInterview: boolean } }

const fetcher = (url: string) => api<View>(url);

export function InterviewsTab({ defaultMine }: { defaultMine: boolean }) {
  const [filter, setFilter] = useState<"mine" | "upcoming" | "all">(defaultMine ? "mine" : "upcoming");
  const qs = filter === "mine" ? "mine=1" : filter === "upcoming" ? "upcoming=1" : "";
  const { data, error, loading, reload } = useLoad(`/api/recruitment/interviews?${qs}`, fetcher);
  const [editing, setEditing] = useState<Row | null>(null);
  const [form, setForm] = useState({ scheduledAt: "", interviewerUserId: "" });
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function reschedule() {
    if (!editing) return;
    setBusy(true);
    setFormError(null);
    try {
      await patch("/api/recruitment/interviews", { id: editing.id, scheduledAt: new Date(form.scheduledAt).toISOString(), interviewerUserId: form.interviewerUserId || null });
      toast.success("Interview rescheduled");
      setEditing(null);
      await reload();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Could not reschedule");
    }
    setBusy(false);
  }

  async function cancel(row: Row) {
    if (!window.confirm(`Cancel round ${row.round} with ${row.application.candidateName}?`)) return;
    try {
      await patch("/api/recruitment/interviews", { id: row.id, action: "cancel" });
      toast.success("Interview cancelled");
      await reload();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Could not cancel");
    }
  }

  return (
    <div className="space-y-3">
      <Pills label="Interviews" value={filter} onChange={setFilter} options={[["mine", "Assigned to me"], ["upcoming", "Awaiting result"], ["all", "All"]] as const} />
      <ErrorNote message={error} />
      {loading && !data && <Spinner />}
      {data && (
        <Card title="Interviews" subtitle={filter === "mine" ? "Record your feedback after each round" : undefined}>
          {data.interviews.length === 0 ? <EmptyState title="No interviews here" /> : (
            <div className="space-y-2">
              {data.interviews.map((row) => (
                <div key={row.id} className="space-y-1">
                  <InterviewCard row={row} heading={`${row.application.candidateName} (${row.application.opening.title})`} onSaved={reload} />
                  {row.canReschedule && (
                    <div className="flex justify-end gap-1">
                      <button className="btn-secondary" onClick={() => { setEditing(row); setForm({ scheduledAt: localDateTime(row.scheduledAt), interviewerUserId: row.interviewerUserId ?? "" }); setFormError(null); }}><CalendarClock size={14} /> Reschedule</button>
                      <button className="btn-secondary" onClick={() => cancel(row)}><X size={14} /> Cancel</button>
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </Card>
      )}

      <Modal open={!!editing} onClose={() => !busy && setEditing(null)} title="Reschedule interview">
        <div className="space-y-3 text-sm text-slate-600">
          <Field label="Date and time"><input className="input" type="datetime-local" value={form.scheduledAt} onChange={(e) => setForm({ ...form, scheduledAt: e.target.value })} /></Field>
          <Field label="Interviewer">
            <select className="input" value={form.interviewerUserId} onChange={(e) => setForm({ ...form, interviewerUserId: e.target.value })}>
              <option value="">HR panel (no single interviewer)</option>
              {data?.interviewers.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role.toLowerCase()})</option>)}
            </select>
          </Field>
          <ErrorNote message={formError} />
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={() => setEditing(null)} disabled={busy}>Back</button>
            <button className="btn-primary" onClick={reschedule} disabled={busy || !form.scheduledAt}>{busy ? "Saving..." : "Save"}</button>
          </div>
        </div>
      </Modal>
    </div>
  );
}
