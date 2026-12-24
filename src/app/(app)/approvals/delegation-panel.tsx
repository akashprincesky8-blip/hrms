"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, del, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";
import { fmtDate } from "@/lib/utils";

interface Delegation { id: string; fromUserId: string; toUserId: string; module: string | null; moduleLabel: string; startsOn: string; endsOn: string; reason: string | null }
interface Person { name: string; role: string }
interface Option { id: string; name: string; role: string }
interface Payload {
  viewer: { userId: string; role: string; canDelegate: boolean; manageAll: boolean };
  today: string;
  delegations: Delegation[];
  people: Record<string, Person>;
  /** Who can be picked as a delegate: approvers (administrator, HR, manager) within my scope. */
  users: Option[];
  /** Whose approvals can be delegated (whole-company right only). */
  fromUsers: Option[];
  modules: { value: string; label: string }[];
}

const blank = (today: string) => ({ fromUserId: "", toUserId: "", module: "", startsOn: today, endsOn: today, reason: "" });

/**
 * Hand my approvals to a colleague for a date range (leave, travel). The
 * delegate must be an administrator, HR user or manager I work with. An
 * administrator sees and manages every delegation of the company.
 */
export default function DelegationPanel({ adminView = false }: { adminView?: boolean }) {
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(blank(""));
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      setData(await api<Payload>("/api/approvals/delegations"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load delegations");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  if (!data) return error ? <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p> : <Spinner label="Loading delegations…" />;
  const isAdmin = data.viewer.manageAll;
  const name = (id: string) => (id === data.viewer.userId ? "You" : data.people[id]?.name ?? "Former user");
  const rows = adminView ? data.delegations : data.delegations.filter((d) => d.fromUserId === data.viewer.userId || d.toUserId === data.viewer.userId);
  const status = (d: Delegation) => (d.endsOn.slice(0, 10) < data.today ? "ENDED" : d.startsOn.slice(0, 10) > data.today ? "UPCOMING" : "ACTIVE");

  async function save() {
    if (busy) return;
    setBusy(true);
    setFormError(null);
    try {
      await post("/api/approvals/delegations", {
        ...(isAdmin && form.fromUserId ? { fromUserId: form.fromUserId } : {}),
        toUserId: form.toUserId, module: form.module || null, startsOn: form.startsOn, endsOn: form.endsOn, reason: form.reason || undefined,
      });
      setOpen(false);
      toast.success("Delegation saved");
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  async function remove(d: Delegation) {
    if (!window.confirm(`Remove the delegation from ${name(d.fromUserId)} to ${name(d.toUserId)}?`)) return;
    try {
      await del(`/api/approvals/delegations?id=${encodeURIComponent(d.id)}`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  }

  const fromId = form.fromUserId || data.viewer.userId;
  return (
    <Card
      title={adminView ? "Delegations (all users)" : "My delegations"}
      subtitle="While a delegation is active, the delegate can decide the approvals waiting for the person who delegated."
      action={data.viewer.canDelegate ? <button type="button" className="btn-secondary min-h-[44px]" onClick={() => { setForm(blank(data.today)); setFormError(null); setOpen(true); }}><Plus size={15} /> Delegate</button> : undefined}
    >
      {error && <p className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
      {rows.length === 0 ? (
        <EmptyState title="No delegations" hint="Delegate your approvals before going on leave so nothing waits for you." />
      ) : (
        <ul className="divide-y divide-slate-100">
          {rows.map((d) => (
            <li key={d.id} className="flex flex-wrap items-center gap-3 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="text-sm font-medium text-slate-800">{name(d.fromUserId)} → {name(d.toUserId)}</p>
                <p className="text-xs text-slate-500">{d.moduleLabel} · {fmtDate(d.startsOn)} – {fmtDate(d.endsOn)}{d.reason ? ` · ${d.reason}` : ""}</p>
              </div>
              <Badge tone={status(d) === "ACTIVE" ? "green" : status(d) === "UPCOMING" ? "blue" : "slate"}>{status(d)}</Badge>
              {(isAdmin || d.fromUserId === data.viewer.userId) && (
                <button type="button" className="btn-secondary min-h-[44px] min-w-[44px] !px-3" aria-label={`Remove delegation from ${name(d.fromUserId)} to ${name(d.toUserId)}`} onClick={() => remove(d)}>
                  <Trash2 size={15} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <Modal open={open} onClose={() => setOpen(false)} title="Delegate approvals">
        <div className="space-y-3">
          {isAdmin && (
            <Field label="Approvals of">
              <select className="input min-h-[44px]" value={form.fromUserId} onChange={(e) => setForm({ ...form, fromUserId: e.target.value })}>
                <option value="">Me</option>
                {data.fromUsers.filter((u) => u.id !== data.viewer.userId).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
              </select>
            </Field>
          )}
          <Field label="Delegate to" hint="Administrators, HR users and managers you work with">
            <select className="input min-h-[44px]" value={form.toUserId} onChange={(e) => setForm({ ...form, toUserId: e.target.value })}>
              <option value="">Select a person</option>
              {data.users.filter((u) => u.id !== fromId).map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
            </select>
          </Field>
          <Field label="Module">
            <select className="input min-h-[44px]" value={form.module} onChange={(e) => setForm({ ...form, module: e.target.value })}>
              <option value="">All modules</option>
              {data.modules.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
            </select>
          </Field>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="From"><input type="date" className="input min-h-[44px]" value={form.startsOn} onChange={(e) => setForm({ ...form, startsOn: e.target.value, endsOn: e.target.value > form.endsOn ? e.target.value : form.endsOn })} /></Field>
            <Field label="To"><input type="date" className="input min-h-[44px]" value={form.endsOn} min={form.startsOn} onChange={(e) => setForm({ ...form, endsOn: e.target.value })} /></Field>
          </div>
          <Field label="Reason (optional)"><input className="input min-h-[44px]" maxLength={500} value={form.reason} onChange={(e) => setForm({ ...form, reason: e.target.value })} /></Field>
          {formError && <p role="alert" className="text-xs text-red-600">{formError}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className="btn-secondary min-h-[44px]" onClick={() => setOpen(false)}>Cancel</button>
            <button type="button" className="btn-primary min-h-[44px]" disabled={busy || !form.toUserId} onClick={save}>{busy ? "Saving…" : "Save"}</button>
          </div>
        </div>
      </Modal>
    </Card>
  );
}
