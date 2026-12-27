"use client";

import { useEffect, useMemo, useState } from "react";
import { FilePlus } from "lucide-react";
import { api, post } from "@/lib/client";
import { Field, Modal, toast } from "@/components/ui";

interface Template { id: string; kind: string; name: string; isActive: boolean }
interface Kind { value: string; label: string; disciplinary: boolean }
interface Variable { name: string; label: string; source: "auto" | "module" }
interface Meta { templates: Template[]; kinds: Kind[]; variables: Record<string, Variable[]> }
interface Person { id: string; employeeCode: string; firstName: string; lastName: string; status?: string }
interface Preview { subject: string; body: string; missing: string[]; unknown: string[] }

/** Wording choice "write it here" (subject and body typed in the dialog). */
const WRITE = "write";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** Same format as dates HRMS fills into letters: "26 Dec 2026". */
const letterDate = (iso: string) => {
  const [y, m, d] = iso.split("-");
  return `${d} ${MONTHS[Number(m) - 1] ?? m} ${y}`;
};
/** Placeholders named like dates get a date picker (lastWorkingDay, confirmedOn, effectiveFrom...). */
const isDateField = (name: string) => /(Date|Day|On|From|Until|By)$/.test(name);

/** "Issue letter" for letters.manage: free-standing letters such as experience and relieving letters. */
export function IssueLetterButton({ onIssued }: { onIssued: () => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="btn-primary" onClick={() => setOpen(true)}><FilePlus size={15} /> Issue letter</button>
      {open && (
        <IssueLetterModal
          onClose={() => setOpen(false)}
          onIssued={(refNo) => { setOpen(false); toast.success(`Letter ${refNo} issued`); onIssued(); }}
        />
      )}
    </>
  );
}

function IssueLetterModal({ onClose, onIssued }: { onClose: () => void; onIssued: (refNo: string) => void }) {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState("");
  const [wording, setWording] = useState("");
  const [subject, setSubject] = useState("");
  const [body, setBody] = useState("");
  const [to, setTo] = useState<"employee" | "other">("employee");
  const [q, setQ] = useState("");
  const [matches, setMatches] = useState<Person[]>([]);
  const [employee, setEmployee] = useState<Person | null>(null);
  const [recipient, setRecipient] = useState("");
  const [values, setValues] = useState<Record<string, string>>({});
  // Placeholders HRMS cannot fill, gathered from every preview so a field
  // stays on screen after it is filled in.
  const [fields, setFields] = useState<string[]>([]);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [busy, setBusy] = useState(false);

  // Disciplinary letters come from a case and offers from Recruitment.
  const kinds = useMemo(() => meta?.kinds.filter((k) => !k.disciplinary && k.value !== "OFFER") ?? [], [meta]);
  const templates = useMemo(() => meta?.templates.filter((t) => t.kind === kind && t.isActive) ?? [], [meta, kind]);

  useEffect(() => {
    api<Meta>("/api/letters/templates?active=1").then((m) => {
      setMeta(m);
      const usable = m.kinds.filter((k) => !k.disciplinary && k.value !== "OFFER");
      const first = usable.find((k) => k.value === "EXPERIENCE") ?? usable[0];
      if (first) chooseKind(first.value, m);
    }).catch((e: Error) => setError(e.message));
    // chooseKind only sets state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function chooseKind(value: string, m: Meta | null = meta) {
    setKind(value);
    setWording(m?.templates.find((t) => t.kind === value && t.isActive)?.id ?? WRITE);
    setFields([]); setPreview(null);
  }

  // Employee search (exited people included: relieving and experience letters are for leavers).
  useEffect(() => {
    if (to !== "employee" || q.trim().length < 2) { setMatches([]); return; }
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ q: q.trim(), status: "ALL", page: "1", pageSize: "20" });
      api<{ employees: Person[] }>(`/api/employees?${params}`).then((d) => setMatches(d.employees)).catch(() => setMatches([]));
    }, 250);
    return () => clearTimeout(timer);
  }, [q, to]);

  const vars = useMemo(() => Object.fromEntries(fields.flatMap((name) => {
    const value = values[name]?.trim();
    return value ? [[name, isDateField(name) && /^\d{4}-\d{2}-\d{2}$/.test(value) ? letterDate(value) : value]] : [];
  })), [fields, values]);

  const writing = wording === WRITE;
  const wordingReady = writing ? !!subject.trim() && !!body.trim() : !!wording;
  const employeeId = to === "employee" ? employee?.id : undefined;

  // Live preview: real employee values, then the fields typed here, then samples.
  useEffect(() => {
    if (!kind || !wordingReady) { setPreview(null); return; }
    let cancelled = false;
    const timer = setTimeout(async () => {
      setPreviewing(true);
      try {
        const result = await post<Preview>("/api/letters/templates/preview", {
          kind, ...(writing ? { subject, body } : { templateId: wording }), ...(employeeId ? { employeeId } : {}), vars,
        });
        if (cancelled) return;
        setPreview(result);
        // Employee fields fill themselves once the employee is chosen.
        const auto = new Set(meta?.variables[kind]?.filter((v) => v.source === "auto").map((v) => v.name) ?? []);
        const ask = result.missing.filter((name) => !(to === "employee" && !employeeId && auto.has(name)));
        // Keep the same array when nothing is new: a new one would re-run this preview.
        setFields((f) => (ask.some((name) => !f.includes(name)) ? [...new Set([...f, ...ask])] : f));
        setError(null);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : "Preview failed");
      } finally {
        if (!cancelled) setPreviewing(false);
      }
    }, 400);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [kind, wording, writing, wordingReady, subject, body, employeeId, vars, meta, to]);

  const labelOf = (name: string) => meta?.variables[kind]?.find((v) => v.name === name)?.label ?? name;
  const recipientReady = to === "employee" ? !!employee : !!recipient.trim();
  const unfilled = fields.filter((name) => !vars[name] && preview?.missing.includes(name));
  const canIssue = !!preview && !previewing && wordingReady && recipientReady && unfilled.length === 0 && !busy;

  async function issue() {
    setBusy(true); setError(null);
    try {
      const result = await post<{ letter: { id: string; refNo: string } }>("/api/letters", {
        kind, ...(writing ? { subject, body } : { templateId: wording }),
        ...(to === "employee" ? { employeeId: employee?.id } : { recipient: recipient.trim() }), vars,
      });
      onIssued(result.letter.refNo);
    } catch (e) {
      setError(e instanceof Error ? e.message : "The letter was not issued");
    }
    setBusy(false);
  }

  return (
    <Modal open onClose={onClose} title="Issue letter" wide dirty={!!(subject || body || employee || recipient || Object.keys(values).length)}>
      {!meta ? (
        error ? <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : <p className="text-sm text-slate-500">Loading…</p>
      ) : (
        <div className="space-y-4 text-sm">
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Letter kind" hint="Disciplinary letters are issued from the case; offer letters from Recruitment.">
              <select className="input" value={kind} onChange={(e) => chooseKind(e.target.value)}>
                {kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
              </select>
            </Field>
            <Field label="Wording" hint={templates.length ? undefined : "No active template of this kind: write the letter here, or add a template under Templates."}>
              <select className="input" value={wording} onChange={(e) => { setWording(e.target.value); setFields([]); setPreview(null); }}>
                {templates.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
                <option value={WRITE}>Write it here</option>
              </select>
            </Field>
          </div>

          {writing && (
            <>
              <Field label="Subject"><input className="input" value={subject} maxLength={300} onChange={(e) => setSubject(e.target.value)} placeholder="e.g. Experience certificate" /></Field>
              <Field label="Body" hint="Placeholders such as {{employeeName}}, {{designation}}, {{joiningDate}} and {{companyName}} are filled in for you.">
                <textarea className="input min-h-[140px] font-mono text-xs" value={body} maxLength={20000} onChange={(e) => setBody(e.target.value)} />
              </Field>
            </>
          )}

          <Field label="Addressed to">
            <div className="mb-2 flex gap-4">
              <label className="flex items-center gap-1.5"><input type="radio" checked={to === "employee"} onChange={() => setTo("employee")} /> An employee</label>
              <label className="flex items-center gap-1.5"><input type="radio" checked={to === "other"} onChange={() => { setTo("other"); setEmployee(null); }} /> Someone else</label>
            </div>
            {to === "employee" ? (
              employee ? (
                <div className="flex items-center justify-between gap-2 rounded-lg border border-slate-200 px-3 py-2">
                  <span><b>{employee.firstName} {employee.lastName}</b> <span className="text-slate-500">({employee.employeeCode}{employee.status === "EXITED" ? " · exited" : ""})</span></span>
                  <button type="button" className="btn-secondary !px-2.5 !py-1" onClick={() => { setEmployee(null); setFields([]); }}>Change</button>
                </div>
              ) : (
                <>
                  <input className="input" aria-label="Search employee" placeholder="Search name or code (2+ letters)" value={q} onChange={(e) => setQ(e.target.value)} />
                  {matches.length > 0 && (
                    <div className="mt-1 max-h-48 overflow-y-auto rounded-lg border border-slate-100">
                      {matches.map((p) => (
                        <button key={p.id} type="button" className="block w-full px-3 py-1.5 text-left hover:bg-slate-50" onClick={() => { setEmployee(p); setQ(""); setMatches([]); setFields([]); }}>
                          {p.firstName} {p.lastName} <span className="text-xs text-slate-500">{p.employeeCode}{p.status === "EXITED" ? " · exited" : ""}</span>
                        </button>
                      ))}
                    </div>
                  )}
                </>
              )
            ) : (
              <input className="input" aria-label="Recipient" placeholder="Name and address of the recipient" maxLength={200} value={recipient} onChange={(e) => setRecipient(e.target.value)} />
            )}
          </Field>

          {fields.length > 0 && (
            <div className="rounded-lg border border-amber-200 bg-amber-50/60 p-3">
              <p className="mb-2 text-xs font-medium text-amber-900">Fill these letter fields (HRMS cannot fill them for this letter):</p>
              <div className="grid gap-3 md:grid-cols-2">
                {fields.map((name) => (
                  <Field key={name} label={labelOf(name)} hint={`{{${name}}}`}>
                    <input className="input" type={isDateField(name) ? "date" : "text"} maxLength={4000} value={values[name] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [name]: e.target.value }))} />
                  </Field>
                ))}
              </div>
            </div>
          )}

          {preview && (
            <div>
              <p className="mb-1 text-xs font-medium text-slate-500">Preview{unfilled.length ? " (sample values stand in for the empty fields)" : ""}</p>
              <div className="max-h-72 overflow-y-auto rounded-lg border border-slate-200 bg-white p-3">
                <p className="mb-2 font-semibold">{preview.subject}</p>
                <p className="whitespace-pre-wrap text-slate-700">{preview.body}</p>
              </div>
              {preview.unknown.length > 0 && <p className="mt-1 text-xs text-amber-700">This wording uses placeholders HRMS does not know: {preview.unknown.join(", ")}. Fill them above or edit the template.</p>}
            </div>
          )}

          {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-red-700">{error}</p>}
          <div className="flex justify-end gap-2">
            <button className="btn-secondary" onClick={onClose}>Cancel</button>
            <button className="btn-primary" disabled={!canIssue} onClick={issue}>{busy ? "Issuing…" : "Issue letter"}</button>
          </div>
        </div>
      )}
    </Modal>
  );
}
