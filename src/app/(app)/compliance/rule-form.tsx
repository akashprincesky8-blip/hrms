"use client";

import type { ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Field } from "@/components/ui";
import {
  KIND_META, MONTH_NAMES, RULE_KINDS, STATE_SUGGESTIONS, parsePayload, sourceRefSchema,
  type FieldSpec, type RuleKind,
} from "@/lib/statutory-rules";

/** Raw form values: strings for inputs, booleans for "none" ticks, arrays for tables and months. */
type Raw = Record<string, unknown>;

export interface RuleDraft {
  id?: string;
  kind: RuleKind;
  state: string;
  effectiveFrom: string;
  effectiveTo: string;
  sourceRef: string;
  notes: string;
  raw: Raw;
}

const NONE = ":none";

function blank(spec: FieldSpec): unknown {
  switch (spec.type) {
    case "table": return [];
    case "months": return [];
    case "select": return spec.options.some((o) => o.value === "ALL") ? "ALL" : "";
    default: return "";
  }
}

/** A new empty table row (no values are pre-filled except "applies to everyone"). */
function blankRow(columns: FieldSpec[]): Raw {
  return Object.fromEntries(columns.map((c) => [c.key, blank(c)]));
}

/** Stored payload → raw form values. */
export function toRaw(specs: FieldSpec[], payload: Record<string, unknown> | null | undefined): Raw {
  const raw: Raw = {};
  for (const spec of specs) {
    const v = payload?.[spec.key];
    switch (spec.type) {
      case "number":
        raw[spec.key] = typeof v === "number" ? String(v) : "";
        if (spec.nullable) raw[spec.key + NONE] = payload != null && v === null;
        break;
      case "boolean": raw[spec.key] = v === true ? "yes" : v === false ? "no" : ""; break;
      case "month": raw[spec.key] = typeof v === "number" ? String(v) : ""; break;
      case "months": raw[spec.key] = Array.isArray(v) ? v.filter((m): m is number => typeof m === "number") : []; break;
      case "table": raw[spec.key] = Array.isArray(v) ? v.map((row) => toRaw(spec.columns, row as Record<string, unknown>)) : []; break;
      default: raw[spec.key] = typeof v === "string" ? v : spec.type === "select" ? blank(spec) : "";
    }
  }
  return raw;
}

/** Raw form values → payload; blanks become undefined so the schema names the missing field. */
export function toPayload(specs: FieldSpec[], raw: Raw): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const spec of specs) {
    const v = raw[spec.key];
    switch (spec.type) {
      case "number":
        out[spec.key] = spec.nullable && raw[spec.key + NONE] ? null : v === "" || v == null ? undefined : Number(v);
        break;
      case "boolean": out[spec.key] = v === "yes" ? true : v === "no" ? false : undefined; break;
      case "month": out[spec.key] = v === "" || v == null ? undefined : Number(v); break;
      case "months": out[spec.key] = [...((v as number[]) ?? [])].sort((a, b) => a - b); break;
      case "table": out[spec.key] = ((v as Raw[]) ?? []).map((row) => toPayload(spec.columns, row)); break;
      default: out[spec.key] = v === "" ? undefined : v;
    }
  }
  return out;
}

export function emptyDraft(kind: RuleKind): RuleDraft {
  return { kind, state: "", effectiveFrom: "", effectiveTo: "", sourceRef: "", notes: "", raw: toRaw(KIND_META[kind].fields, null) };
}

/** Client-side check with the same schema the server uses; returns the first problem or the request body. */
export function draftBody(d: RuleDraft): { error: string } | { body: Record<string, unknown> } {
  const payload = toPayload(KIND_META[d.kind].fields, d.raw);
  const parsed = parsePayload(d.kind, payload);
  if (!parsed.success) return { error: parsed.message };
  if (!d.effectiveFrom) return { error: "Effective from is required" };
  const source = sourceRefSchema.safeParse(d.sourceRef);
  if (!source.success) return { error: `Source: ${source.error.issues[0]?.message}` };
  return { body: { kind: d.kind, state: d.state.trim() || null, effectiveFrom: d.effectiveFrom, effectiveTo: d.effectiveTo || null, payload, sourceRef: d.sourceRef, notes: d.notes.trim() || null } };
}

export function RuleForm({ draft, onChange, editing }: { draft: RuleDraft; onChange: (d: RuleDraft) => void; editing: boolean }) {
  const meta = KIND_META[draft.kind];
  const set = (patch: Partial<RuleDraft>) => onChange({ ...draft, ...patch });
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Rule type">
          <select className="input" value={draft.kind} disabled={editing} onChange={(e) => onChange(emptyDraft(e.target.value as RuleKind))}>
            {RULE_KINDS.map((k) => <option key={k} value={k}>{KIND_META[k].label}</option>)}
          </select>
        </Field>
        {meta.stateMode !== "none" ? (
          <Field label={meta.stateMode === "required" ? "State / UT code *" : "State / UT code (blank = all states)"} hint="Same code as on your plants, e.g. MH">
            <input className="input uppercase" list="state-codes" maxLength={3} value={draft.state} disabled={editing} onChange={(e) => set({ state: e.target.value.toUpperCase() })} />
            <datalist id="state-codes">{STATE_SUGGESTIONS.map((s) => <option key={s.code} value={s.code}>{s.name}</option>)}</datalist>
          </Field>
        ) : (
          <p className="self-end pb-2 text-xs text-slate-500">Central rule: applies in every state.</p>
        )}
        <Field label="Effective from *">
          <input type="date" className="input" value={draft.effectiveFrom} onChange={(e) => set({ effectiveFrom: e.target.value })} />
        </Field>
        <Field label="Effective to" hint="Leave blank if the notification has no end date">
          <input type="date" className="input" value={draft.effectiveTo} onChange={(e) => set({ effectiveTo: e.target.value })} />
        </Field>
      </div>
      <Field label="Source (notification no. / official link) *" hint="Notification number and date, or the official government URL this rule is copied from">
        <input className="input" value={draft.sourceRef} maxLength={500} onChange={(e) => set({ sourceRef: e.target.value })} />
      </Field>
      <p className="text-xs text-slate-500">{meta.summary} Type each value exactly as printed in the notification.</p>
      <PayloadFields specs={meta.fields} raw={draft.raw} onChange={(raw) => set({ raw })} />
      <Field label="Notes (optional)">
        <textarea className="input min-h-16" maxLength={1000} value={draft.notes} onChange={(e) => set({ notes: e.target.value })} />
      </Field>
    </div>
  );
}

function PayloadFields({ specs, raw, onChange }: { specs: FieldSpec[]; raw: Raw; onChange: (raw: Raw) => void }) {
  const put = (key: string, value: unknown) => onChange({ ...raw, [key]: value });
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {specs.map((spec) => <div key={spec.key} className={spec.type === "table" || spec.type === "months" ? "sm:col-span-2" : undefined}>{input(spec, raw, put)}</div>)}
    </div>
  );
}

function input(spec: FieldSpec, raw: Raw, put: (key: string, value: unknown) => void): ReactNode {
  const value = raw[spec.key];
  switch (spec.type) {
    case "number": {
      const none = spec.nullable ? raw[spec.key + NONE] === true : false;
      return (
        <Field label={`${spec.label} (${spec.unit})`} hint={spec.help}>
          <input type="number" step="any" min={0} inputMode="decimal" className="input" value={none ? "" : String(value ?? "")} disabled={none} onChange={(e) => put(spec.key, e.target.value)} />
          {spec.nullable && (
            <span className="mt-1 flex items-center gap-1.5 text-xs text-slate-600">
              <input type="checkbox" checked={none} onChange={(e) => put(spec.key + NONE, e.target.checked)} /> {spec.nullable}
            </span>
          )}
        </Field>
      );
    }
    case "boolean":
      return (
        <Field label={spec.label} hint={spec.help}>
          <select className="input" value={String(value ?? "")} onChange={(e) => put(spec.key, e.target.value)}>
            <option value="">Choose…</option><option value="yes">Yes</option><option value="no">No</option>
          </select>
        </Field>
      );
    case "select":
      return (
        <Field label={spec.label} hint={spec.help}>
          <select className="input" value={String(value ?? "")} onChange={(e) => put(spec.key, e.target.value)}>
            <option value="">Choose…</option>
            {spec.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
          </select>
        </Field>
      );
    case "month":
      return (
        <Field label={spec.label} hint={spec.help}>
          <select className="input" value={String(value ?? "")} onChange={(e) => put(spec.key, e.target.value)}>
            <option value="">Choose…</option>
            {MONTH_NAMES.map((m, i) => <option key={m} value={i + 1}>{m}</option>)}
          </select>
        </Field>
      );
    case "months": {
      const chosen = (value as number[]) ?? [];
      return (
        <fieldset>
          <legend className="mb-1 text-xs font-medium text-slate-600">{spec.label}</legend>
          <div className="flex flex-wrap gap-2">
            {MONTH_NAMES.map((m, i) => (
              <label key={m} className="flex items-center gap-1 rounded-md border border-slate-200 px-2 py-1 text-xs">
                <input type="checkbox" checked={chosen.includes(i + 1)} onChange={(e) => put(spec.key, e.target.checked ? [...chosen, i + 1] : chosen.filter((x) => x !== i + 1))} /> {m}
              </label>
            ))}
          </div>
          {spec.help && <p className="mt-1 text-[11px] text-slate-400">{spec.help}</p>}
        </fieldset>
      );
    }
    case "table": {
      const rows = (value as Raw[]) ?? [];
      const setRows = (next: Raw[]) => put(spec.key, next);
      return (
        <fieldset className="space-y-2">
          <legend className="text-xs font-medium text-slate-600">{spec.label}</legend>
          {spec.help && <p className="text-[11px] text-slate-400">{spec.help}</p>}
          {rows.map((row, i) => (
            <div key={i} className="rounded-lg border border-slate-200 bg-slate-50/60 p-3">
              <div className="mb-2 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700">{spec.rowLabel} {i + 1}</span>
                <button type="button" className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" aria-label={`Remove ${spec.rowLabel} ${i + 1}`} onClick={() => setRows(rows.filter((_, j) => j !== i))}>
                  <Trash2 size={14} />
                </button>
              </div>
              <PayloadFields specs={spec.columns} raw={row} onChange={(next) => setRows(rows.map((r, j) => (j === i ? next : r)))} />
            </div>
          ))}
          <button type="button" className="btn-secondary" onClick={() => setRows([...rows, blankRow(spec.columns)])}>
            <Plus size={14} /> Add {spec.rowLabel.toLowerCase()}
          </button>
        </fieldset>
      );
    }
    default:
      return (
        <Field label={spec.label} hint={spec.help}>
          <input className="input" value={String(value ?? "")} onChange={(e) => put(spec.key, e.target.value)} />
        </Field>
      );
  }
}

/** Read-only rendering of a stored payload with the same labels and units. */
export function PayloadView({ specs, payload }: { specs: FieldSpec[]; payload: Record<string, unknown> }) {
  return (
    <dl className="grid gap-x-6 gap-y-1.5 text-sm sm:grid-cols-2">
      {specs.map((spec) => {
        const v = payload?.[spec.key];
        if (spec.type === "table") {
          const rows = Array.isArray(v) ? (v as Record<string, unknown>[]) : [];
          return (
            <div key={spec.key} className="sm:col-span-2">
              <dt className="text-xs font-medium text-slate-500">{spec.label}</dt>
              <dd className="mt-1 space-y-1.5">
                {rows.length === 0 && <span className="text-slate-400">None</span>}
                {rows.map((row, i) => (
                  <div key={i} className="rounded-md border border-slate-100 bg-slate-50 px-3 py-2">
                    <p className="mb-1 text-xs font-semibold text-slate-600">{spec.rowLabel} {i + 1}</p>
                    <PayloadView specs={spec.columns} payload={row} />
                  </div>
                ))}
              </dd>
            </div>
          );
        }
        return (
          <div key={spec.key} className="flex justify-between gap-3 border-b border-slate-50 py-0.5">
            <dt className="text-slate-500">{spec.label}</dt>
            <dd className="text-right font-medium text-slate-800">{display(spec, v)}</dd>
          </div>
        );
      })}
    </dl>
  );
}

function display(spec: FieldSpec, v: unknown): string {
  switch (spec.type) {
    case "number": return v === null || v === undefined ? spec.nullable ?? "—" : `${v} ${spec.unit}`;
    case "boolean": return v === true ? "Yes" : v === false ? "No" : "—";
    case "select": return spec.options.find((o) => o.value === v)?.label ?? String(v ?? "—");
    case "month": return typeof v === "number" ? MONTH_NAMES[v - 1] ?? String(v) : "—";
    case "months": return Array.isArray(v) && v.length ? v.map((m) => MONTH_NAMES[Number(m) - 1] ?? m).join(", ") : "—";
    default: return String(v ?? "—");
  }
}
