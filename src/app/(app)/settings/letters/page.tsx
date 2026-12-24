"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Eye, Plus, Save, Trash2 } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Spinner } from "@/components/ui";

interface Variable { name: string; label: string; source: "auto" | "module" }
interface Template { id: string; kind: string; name: string; subject: string; body: string; isActive: boolean; version: number; updatedAt: string; placeholders: string[]; unknownPlaceholders: string[] }
interface Data {
  templates: Template[];
  kinds: { value: string; label: string; disciplinary: boolean }[];
  variables: Record<string, Variable[]>;
  defaults: Record<string, { subject: string; body: string } | undefined>;
}
interface Preview { subject: string; body: string; missing: string[]; unknown: string[] }
type Draft = { id: string | null; kind: string; name: string; subject: string; body: string; isActive: boolean };

const EMPTY: Draft = { id: null, kind: "SHOW_CAUSE", name: "", subject: "", body: "", isActive: true };

/** Letter template manager (letters.manage). Templates are plain text with {{placeholders}}. */
export default function LetterTemplatesPage() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  const load = useCallback(async () => {
    try {
      setData(await api<Data>("/api/letters/templates"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const grouped = useMemo(() => {
    const map = new Map<string, Template[]>();
    for (const t of data?.templates ?? []) map.set(t.kind, [...(map.get(t.kind) ?? []), t]);
    return map;
  }, [data]);

  const kindLabel = (kind: string) => data?.kinds.find((k) => k.value === kind)?.label ?? kind;
  const variables = data?.variables[draft.kind] ?? [];

  function edit(t: Template) {
    setDraft({ id: t.id, kind: t.kind, name: t.name, subject: t.subject, body: t.body, isActive: t.isActive });
    setPreview(null); setMessage(null); setError(null);
  }

  function insert(name: string) {
    const token = `{{${name}}}`;
    const el = bodyRef.current;
    if (!el) { setDraft((d) => ({ ...d, body: d.body + token })); return; }
    const start = el.selectionStart ?? draft.body.length;
    const end = el.selectionEnd ?? start;
    const body = draft.body.slice(0, start) + token + draft.body.slice(end);
    setDraft((d) => ({ ...d, body }));
    requestAnimationFrame(() => { el.focus(); el.setSelectionRange(start + token.length, start + token.length); });
  }

  async function run(fn: () => Promise<string>) {
    setBusy(true); setError(null); setMessage(null);
    try { setMessage(await fn()); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }

  const save = () => run(async () => {
    const body = { name: draft.name, subject: draft.subject, body: draft.body, isActive: draft.isActive };
    const res = draft.id
      ? await patch<{ template: Template; warnings: string[] }>(`/api/letters/templates/${draft.id}`, body)
      : await post<{ template: Template; warnings: string[] }>("/api/letters/templates", { ...body, kind: draft.kind });
    await load();
    edit(res.template);
    return res.warnings.length ? `Saved (version ${res.template.version}). Check these placeholders: ${res.warnings.join(", ")}` : `Saved (version ${res.template.version}).`;
  });

  const remove = () => {
    if (!draft.id) return;
    if (!window.confirm(`Delete template "${draft.name}"? A template already used for letters is deactivated instead.`)) return;
    return removeConfirmed();
  };
  const removeConfirmed = () => run(async () => {
    if (!draft.id) return "";
    const res = await del<{ deleted: boolean; deactivated: boolean }>(`/api/letters/templates/${draft.id}`);
    await load();
    setDraft(EMPTY);
    return res.deleted ? "Template deleted." : "Template was used for letters, so it was deactivated instead.";
  });

  const showPreview = () => run(async () => {
    setPreview(await post<Preview>("/api/letters/templates/preview", { kind: draft.kind, subject: draft.subject, body: draft.body }));
    return "";
  });

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Letter templates</h1>
          <p className="text-sm text-slate-500">Plain text with {"{{placeholders}}"}. Issued letters keep their own copy, so editing a template never changes a letter already sent.</p>
        </div>
        <button className="btn-secondary" onClick={() => { setDraft(EMPTY); setPreview(null); }}><Plus size={15} /> New template</button>
      </div>
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}

      {!data ? <Spinner /> : (
        <div className="grid gap-5 lg:grid-cols-3">
          <Card title="Templates">
            {data.templates.length === 0 ? <EmptyState title="No templates yet" hint="Built-in wording is used for disciplinary letters until you add one." /> : (
              <div className="space-y-3">
                {[...grouped.entries()].map(([kind, rows]) => (
                  <div key={kind}>
                    <p className="text-xs font-semibold uppercase text-slate-500">{kindLabel(kind)}</p>
                    <ul className="mt-1 space-y-1">
                      {rows.map((t) => (
                        <li key={t.id}>
                          <button type="button" onClick={() => edit(t)} className={`w-full rounded-md px-2 py-1.5 text-left text-sm hover:bg-slate-50 ${draft.id === t.id ? "bg-brand-50" : ""}`}>
                            <span className="font-medium">{t.name}</span> <span className="text-xs text-slate-400">v{t.version}</span>{" "}
                            {!t.isActive && <Badge>inactive</Badge>}{t.unknownPlaceholders.length > 0 && <Badge tone="amber">check placeholders</Badge>}
                          </button>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
              </div>
            )}
            <p className="mt-3 text-[11px] text-slate-400">When several active templates share a kind, the first by name is used unless one is chosen when issuing.</p>
          </Card>

          <div className="space-y-5 lg:col-span-2">
            <Card title={draft.id ? `Edit: ${draft.name}` : "New template"}>
              <div className="space-y-3 text-sm">
                <div className="grid gap-3 sm:grid-cols-2">
                  <Field label="Kind" hint={draft.id ? "The kind of a saved template cannot change." : undefined}>
                    <select className="input" value={draft.kind} disabled={!!draft.id} onChange={(e) => setDraft({ ...draft, kind: e.target.value })}>
                      {data.kinds.map((k) => <option key={k.value} value={k.value}>{k.label}{k.disciplinary ? " (disciplinary)" : ""}</option>)}
                    </select>
                  </Field>
                  <Field label="Name"><input className="input" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} maxLength={120} /></Field>
                </div>
                <Field label="Subject"><input className="input" value={draft.subject} onChange={(e) => setDraft({ ...draft, subject: e.target.value })} maxLength={300} /></Field>
                <Field label="Body">
                  <textarea ref={bodyRef} className="input min-h-[260px] font-mono text-[13px]" value={draft.body} onChange={(e) => setDraft({ ...draft, body: e.target.value })} maxLength={20000} />
                </Field>
                <label className="flex items-center gap-2 text-sm text-slate-600">
                  <input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} /> Active
                  <span className="text-xs text-slate-400">(editing the text of an active template bumps its version)</span>
                </label>
                <div className="flex flex-wrap justify-end gap-2">
                  {data.defaults[draft.kind] && !draft.body && (
                    <button type="button" className="btn-secondary" onClick={() => setDraft({ ...draft, subject: data.defaults[draft.kind]!.subject, body: data.defaults[draft.kind]!.body })}>Start from built-in wording</button>
                  )}
                  {draft.id && <button type="button" className="btn-danger" disabled={busy} onClick={remove}><Trash2 size={14} /> Delete</button>}
                  <button type="button" className="btn-secondary" disabled={busy || (!draft.subject && !draft.body)} onClick={showPreview}><Eye size={14} /> Preview</button>
                  <button type="button" className="btn-primary" disabled={busy || !draft.name.trim() || !draft.subject.trim() || !draft.body.trim()} onClick={save}><Save size={14} /> Save</button>
                </div>
              </div>
            </Card>

            <Card title="Placeholders for this kind" subtitle="Click to insert at the cursor. Every placeholder needs a value when the letter is issued, or the letter is refused.">
              <div className="flex flex-wrap gap-1.5">
                {variables.map((v) => (
                  <button key={v.name} type="button" title={`${v.label}${v.source === "module" ? " (supplied by the issuing module)" : ""}`} onClick={() => insert(v.name)}
                    className={`rounded-md border px-2 py-1 font-mono text-xs hover:bg-slate-50 ${v.source === "module" ? "border-amber-200 text-amber-800" : "border-slate-200 text-slate-700"}`}>
                    {`{{${v.name}}}`}
                  </button>
                ))}
              </div>
              <ul className="mt-3 grid gap-x-6 gap-y-0.5 text-xs text-slate-500 sm:grid-cols-2">
                {variables.map((v) => <li key={v.name}><span className="font-mono text-slate-700">{v.name}</span>: {v.label}</li>)}
              </ul>
            </Card>

            {preview && (
              <Card title="Preview" subtitle="Sample values fill anything not known yet. Nothing is issued.">
                {(preview.missing.length > 0 || preview.unknown.length > 0) && (
                  <div className="mb-3 space-y-1 text-xs">
                    {preview.unknown.length > 0 && <p className="text-red-700">Not a placeholder of this kind: {preview.unknown.join(", ")}</p>}
                    {preview.missing.length > 0 && <p className="text-amber-700">Filled with samples here: {preview.missing.join(", ")}</p>}
                  </div>
                )}
                <p className="mb-2 font-semibold">{preview.subject}</p>
                <div className="whitespace-pre-wrap rounded-md border border-slate-100 bg-slate-50 p-3 font-serif text-sm">{preview.body}</div>
              </Card>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
