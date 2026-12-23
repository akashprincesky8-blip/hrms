"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Modal, Spinner, toast } from "@/components/ui";

interface Step { level: number; approverType: string; role: string | null; userId: string | null; slaHours: number | null }
interface Policy {
  id: string; module: string; name: string; priority: number; isActive: boolean; pendingCount: number;
  minAmount: string | null; maxAmount: string | null; minDays: string | null; maxDays: string | null;
  locationId: string | null; departmentId: string | null; steps: Step[];
}
interface Option { value: string; label: string }
interface Payload {
  policies: Policy[]; modules: Option[]; approverTypes: Option[]; roles: string[];
  users: { id: string; name: string; role: string }[];
  departments: { id: string; name: string; code: string }[];
  locations: { id: string; name: string; code: string | null }[];
}
interface StepForm { approverType: string; role: string; userId: string; slaHours: string }
interface PolicyForm {
  id?: string; module: string; name: string; priority: string; isActive: boolean;
  minAmount: string; maxAmount: string; minDays: string; maxDays: string; locationId: string; departmentId: string;
  steps: StepForm[];
}

const blankStep = (): StepForm => ({ approverType: "REPORTING_MANAGER", role: "", userId: "", slaHours: "" });
const blankForm = (module: string): PolicyForm => ({ module, name: "", priority: "100", isActive: true, minAmount: "", maxAmount: "", minDays: "", maxDays: "", locationId: "", departmentId: "", steps: [blankStep()] });
const numberOrNull = (value: string) => (value.trim() === "" ? null : Number(value));

export default function PolicyBuilder() {
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [module, setModule] = useState("");
  const [form, setForm] = useState<PolicyForm | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const payload = await api<Payload>("/api/approvals/policies");
      setData(payload);
      setModule((current) => current || payload.modules[0]?.value || "");
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const counts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const p of data?.policies ?? []) map[p.module] = (map[p.module] ?? 0) + 1;
    return map;
  }, [data]);

  if (!data) return error ? <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p> : <Spinner />;
  const policies = data.policies.filter((p) => p.module === module);
  const typeLabel = (value: string) => data.approverTypes.find((t) => t.value === value)?.label ?? value;
  const userName = (id: string | null) => data.users.find((u) => u.id === id)?.name ?? "Inactive user";
  const stepText = (s: Step) => `${s.level}. ${s.approverType === "ROLE" ? `${s.role}` : s.approverType === "USER" ? userName(s.userId) : typeLabel(s.approverType)}${s.slaHours ? ` (${s.slaHours} h)` : ""}`;
  const conditions = (p: Policy) => {
    const parts: string[] = [];
    if (p.minAmount != null || p.maxAmount != null) parts.push(`amount ${p.minAmount ?? "0"} – ${p.maxAmount ?? "any"}`);
    if (p.minDays != null || p.maxDays != null) parts.push(`days ${p.minDays ?? "0"} – ${p.maxDays ?? "any"}`);
    if (p.locationId) parts.push(`plant ${data.locations.find((l) => l.id === p.locationId)?.name ?? "?"}`);
    if (p.departmentId) parts.push(`department ${data.departments.find((d) => d.id === p.departmentId)?.name ?? "?"}`);
    return parts.length ? parts.join(" · ") : "Every request";
  };

  function edit(p: Policy) {
    setFormError(null);
    setForm({
      id: p.id, module: p.module, name: p.name, priority: String(p.priority), isActive: p.isActive,
      minAmount: p.minAmount ?? "", maxAmount: p.maxAmount ?? "", minDays: p.minDays ?? "", maxDays: p.maxDays ?? "",
      locationId: p.locationId ?? "", departmentId: p.departmentId ?? "",
      steps: p.steps.map((s) => ({ approverType: s.approverType, role: s.role ?? "", userId: s.userId ?? "", slaHours: s.slaHours ? String(s.slaHours) : "" })),
    });
  }

  async function save() {
    if (!form || busy) return;
    setBusy(true);
    setFormError(null);
    const body = {
      module: form.module, name: form.name, priority: Number(form.priority || 100), isActive: form.isActive,
      minAmount: numberOrNull(form.minAmount), maxAmount: numberOrNull(form.maxAmount), minDays: numberOrNull(form.minDays), maxDays: numberOrNull(form.maxDays),
      locationId: form.locationId || null, departmentId: form.departmentId || null,
      steps: form.steps.map((s, index) => ({
        level: index + 1, approverType: s.approverType,
        role: s.approverType === "ROLE" ? s.role || null : null,
        userId: s.approverType === "USER" ? s.userId || null : null,
        slaHours: numberOrNull(s.slaHours),
      })),
    };
    try {
      if (form.id) await patch("/api/approvals/policies", { id: form.id, ...body });
      else await post("/api/approvals/policies", body);
      toast.success("Policy saved");
      setForm(null);
      setModule(form.module);
      await load();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  async function toggle(p: Policy) {
    try {
      await patch("/api/approvals/policies", { id: p.id, isActive: !p.isActive });
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  }

  async function remove(p: Policy) {
    if (!window.confirm(`Delete the policy "${p.name}"?`)) return;
    try {
      await del(`/api/approvals/policies?id=${encodeURIComponent(p.id)}`);
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "Failed");
    }
  }

  const setStep = (index: number, change: Partial<StepForm>) => form && setForm({ ...form, steps: form.steps.map((s, i) => (i === index ? { ...s, ...change } : s)) });
  const moveStep = (index: number, by: number) => {
    if (!form) return;
    const steps = [...form.steps];
    const [item] = steps.splice(index, 1);
    steps.splice(index + by, 0, item);
    setForm({ ...form, steps });
  };

  return (
    <Card
      title="Policies"
      subtitle="The first active policy (lowest priority number) whose conditions match a request is used. Without one, any ADMIN or HR user approves in a single step."
      action={<button type="button" className="btn-primary min-h-[44px]" onClick={() => { setFormError(null); setForm(blankForm(module)); }}><Plus size={15} /> Add policy</button>}
    >
      <div className="mb-4 max-w-sm">
        <Field label="Module">
          <select className="input min-h-[44px]" value={module} onChange={(e) => setModule(e.target.value)}>
            {data.modules.map((m) => <option key={m.value} value={m.value}>{m.label}{counts[m.value] ? ` (${counts[m.value]})` : ""}</option>)}
          </select>
        </Field>
      </div>

      {policies.length === 0 ? (
        <EmptyState title="No policy for this module" hint="Requests use the default chain: any ADMIN or HR user approves." />
      ) : (
        <ul className="space-y-3">
          {policies.map((p) => (
            <li key={p.id} className="rounded-lg border border-slate-200 p-3">
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-slate-800">{p.name} <span className="text-xs font-normal text-slate-400">priority {p.priority}</span></p>
                  <p className="text-xs text-slate-500">{conditions(p)}</p>
                  <p className="mt-1 text-xs text-slate-600">{p.steps.map(stepText).join(" → ")}</p>
                  {p.pendingCount > 0 && <p className="mt-1 text-[11px] text-amber-700">{p.pendingCount} pending request{p.pendingCount === 1 ? "" : "s"}</p>}
                </div>
                <Badge tone={p.isActive ? "green" : "slate"}>{p.isActive ? "Active" : "Inactive"}</Badge>
                <div className="flex flex-wrap gap-2">
                  <button type="button" className="btn-secondary min-h-[44px]" onClick={() => toggle(p)}>{p.isActive ? "Deactivate" : "Activate"}</button>
                  <button type="button" className="btn-secondary min-h-[44px] min-w-[44px] !px-3" aria-label={`Edit ${p.name}`} onClick={() => edit(p)}><Pencil size={15} /></button>
                  <button type="button" className="btn-secondary min-h-[44px] min-w-[44px] !px-3" aria-label={`Delete ${p.name}`} onClick={() => remove(p)}><Trash2 size={15} /></button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.id ? "Edit approval policy" : "New approval policy"} wide>
        {form && (
          <div className="space-y-4">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <Field label="Module">
                <select className="input min-h-[44px]" value={form.module} onChange={(e) => setForm({ ...form, module: e.target.value })}>
                  {data.modules.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                </select>
              </Field>
              <Field label="Policy name"><input className="input min-h-[44px]" maxLength={120} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
              <Field label="Priority" hint="Lower numbers are checked first"><input type="number" min={0} max={10000} className="input min-h-[44px]" value={form.priority} onChange={(e) => setForm({ ...form, priority: e.target.value })} /></Field>
              <label className="flex min-h-[44px] items-center gap-2 self-end text-sm text-slate-700">
                <input type="checkbox" className="h-5 w-5" checked={form.isActive} onChange={(e) => setForm({ ...form, isActive: e.target.checked })} /> Active
              </label>
            </div>

            <fieldset className="rounded-lg border border-slate-200 p-3">
              <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Conditions (leave blank for any)</legend>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <Field label="Minimum amount"><input type="number" min={0} className="input min-h-[44px]" value={form.minAmount} onChange={(e) => setForm({ ...form, minAmount: e.target.value })} /></Field>
                <Field label="Maximum amount"><input type="number" min={0} className="input min-h-[44px]" value={form.maxAmount} onChange={(e) => setForm({ ...form, maxAmount: e.target.value })} /></Field>
                <Field label="Minimum days"><input type="number" min={0} step="0.5" className="input min-h-[44px]" value={form.minDays} onChange={(e) => setForm({ ...form, minDays: e.target.value })} /></Field>
                <Field label="Maximum days"><input type="number" min={0} step="0.5" className="input min-h-[44px]" value={form.maxDays} onChange={(e) => setForm({ ...form, maxDays: e.target.value })} /></Field>
                <Field label="Plant">
                  <select className="input min-h-[44px]" value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value })}>
                    <option value="">Any plant</option>
                    {data.locations.map((l) => <option key={l.id} value={l.id}>{l.name}{l.code ? ` (${l.code})` : ""}</option>)}
                  </select>
                </Field>
                <Field label="Department">
                  <select className="input min-h-[44px]" value={form.departmentId} onChange={(e) => setForm({ ...form, departmentId: e.target.value })}>
                    <option value="">Any department</option>
                    {data.departments.map((d) => <option key={d.id} value={d.id}>{d.name} ({d.code})</option>)}
                  </select>
                </Field>
              </div>
            </fieldset>

            <fieldset className="rounded-lg border border-slate-200 p-3">
              <legend className="px-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Approval steps, in order</legend>
              <ol className="space-y-3">
                {form.steps.map((step, index) => (
                  <li key={index} className="rounded-lg bg-slate-50 p-3">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-sm font-medium text-slate-700">Level {index + 1}</span>
                      <div className="flex gap-1">
                        <button type="button" className="btn-secondary min-h-[44px] min-w-[44px] !px-2" aria-label={`Move level ${index + 1} up`} disabled={index === 0} onClick={() => moveStep(index, -1)}><ArrowUp size={15} /></button>
                        <button type="button" className="btn-secondary min-h-[44px] min-w-[44px] !px-2" aria-label={`Move level ${index + 1} down`} disabled={index === form.steps.length - 1} onClick={() => moveStep(index, 1)}><ArrowDown size={15} /></button>
                        <button type="button" className="btn-secondary min-h-[44px] min-w-[44px] !px-2" aria-label={`Remove level ${index + 1}`} disabled={form.steps.length === 1} onClick={() => setForm({ ...form, steps: form.steps.filter((_, i) => i !== index) })}><Trash2 size={15} /></button>
                      </div>
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                      <Field label="Approver">
                        <select className="input min-h-[44px]" value={step.approverType} onChange={(e) => setStep(index, { approverType: e.target.value })}>
                          {data.approverTypes.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
                        </select>
                      </Field>
                      {step.approverType === "ROLE" && (
                        <Field label="Role">
                          <select className="input min-h-[44px]" value={step.role} onChange={(e) => setStep(index, { role: e.target.value })}>
                            <option value="">Select role</option>
                            {data.roles.map((r) => <option key={r} value={r}>{r}</option>)}
                          </select>
                        </Field>
                      )}
                      {step.approverType === "USER" && (
                        <Field label="User">
                          <select className="input min-h-[44px]" value={step.userId} onChange={(e) => setStep(index, { userId: e.target.value })}>
                            <option value="">Select user</option>
                            {data.users.map((u) => <option key={u.id} value={u.id}>{u.name} ({u.role})</option>)}
                          </select>
                        </Field>
                      )}
                      <Field label="SLA hours (optional)"><input type="number" min={1} max={2160} className="input min-h-[44px]" value={step.slaHours} onChange={(e) => setStep(index, { slaHours: e.target.value })} /></Field>
                    </div>
                  </li>
                ))}
              </ol>
              {form.steps.length < 10 && (
                <button type="button" className="btn-secondary mt-3 min-h-[44px]" onClick={() => setForm({ ...form, steps: [...form.steps, blankStep()] })}><Plus size={15} /> Add level</button>
              )}
              <p className="mt-2 text-[11px] text-slate-500">The requester never approves their own request. A level with nobody to approve is skipped; if no level has anyone, company administrators decide.</p>
            </fieldset>

            {formError && <p role="alert" className="text-sm text-red-600">{formError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" className="btn-secondary min-h-[44px]" onClick={() => setForm(null)}>Cancel</button>
              <button type="button" className="btn-primary min-h-[44px]" disabled={busy || form.name.trim().length < 2} onClick={save}>{busy ? "Saving…" : "Save policy"}</button>
            </div>
          </div>
        )}
      </Modal>
    </Card>
  );
}
