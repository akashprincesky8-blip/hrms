"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Check, ChevronRight, Settings2, X } from "lucide-react";
import { api, post } from "@/lib/client";
import { Badge, Card, EmptyState, Field, Spinner, statusTone, toast } from "@/components/ui";
import { cn, fmtInstantDate } from "@/lib/utils";
import DelegationPanel from "./delegation-panel";

interface Summary {
  id: string; module: string; moduleLabel: string; title: string; description: string | null;
  requesterUserId: string | null; status: string; currentLevel: number; levelIndex: number; levelCount: number;
  dueAt: string | null; decidedAt: string | null; createdAt: string; onBehalfOf?: string | null; fallback?: string | null;
}
interface Person { name: string; role: string }
interface Inbox { viewer: { userId: string; role: string }; waiting: Summary[]; mine: Summary[]; people: Record<string, Person> }
interface Step {
  level: number; approverType: string; typeLabel: string; role: string | null; roles?: string[]; userIds: string[];
  slaHours: number | null; skipped?: boolean; fallback?: string; note?: string;
}
interface Action { id: string; level: number; actorUserId: string; onBehalfOf: string | null; decision: string; comment: string | null; createdAt: string }
interface Detail {
  request: Summary & { amount: string | null; days: string | null; isDefaultPolicy: boolean; steps: Step[]; actions: Action[] };
  people: Record<string, Person>;
  canDecide: boolean; onBehalfOf: string | null; fallback?: string | null; canCancel: boolean;
}

type Tab = "waiting" | "mine" | "delegations";

export default function ApprovalsPage() {
  const [inbox, setInbox] = useState<Inbox | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("waiting");
  const [openId, setOpenId] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setInbox(await api<Inbox>("/api/approvals"));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, []);

  useEffect(() => {
    void load();
    // Notifications link here with ?id=<request>.
    const id = new URLSearchParams(window.location.search).get("id");
    if (id) setOpenId(id);
  }, [load]);

  if (!inbox) return error ? <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p> : <Spinner />;
  const name = (id: string | null | undefined) => (!id ? "—" : id === inbox.viewer.userId ? "You" : inbox.people[id]?.name ?? "Former user");
  const list = tab === "waiting" ? inbox.waiting : inbox.mine;
  const tabs: { key: Tab; label: string; count?: number }[] = [
    { key: "waiting", label: "Waiting for me", count: inbox.waiting.length },
    { key: "mine", label: "My requests", count: inbox.mine.filter((r) => r.status === "PENDING").length },
    { key: "delegations", label: "Delegations" },
  ];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Approvals</h1>
          <p className="text-sm text-slate-500">Requests waiting for your decision and the ones you raised</p>
        </div>
        {inbox.viewer.role === "ADMIN" && (
          <Link href="/settings/approvals" className="btn-secondary min-h-[44px]"><Settings2 size={15} /> Approval policies</Link>
        )}
      </div>

      {error && <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}

      <div role="tablist" aria-label="Approval lists" className="flex gap-1 overflow-x-auto rounded-xl border border-slate-200 bg-white p-1">
        {tabs.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            id={`tab-${t.key}`}
            aria-selected={tab === t.key}
            aria-controls={`panel-${t.key}`}
            onClick={() => setTab(t.key)}
            className={cn("min-h-[44px] flex-1 whitespace-nowrap rounded-lg px-4 text-sm font-medium transition", tab === t.key ? "bg-brand-600 text-white" : "text-slate-600 hover:bg-slate-50")}
          >
            {t.label}{t.count ? <span className={cn("ml-2 rounded-full px-1.5 text-xs", tab === t.key ? "bg-white/20" : "bg-slate-100")}>{t.count}</span> : null}
          </button>
        ))}
      </div>

      <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
        {tab === "delegations" ? (
          <DelegationPanel />
        ) : (
          <Card>
            {list.length === 0 ? (
              <EmptyState title={tab === "waiting" ? "Nothing is waiting for you" : "You have not raised any approvals"} hint={tab === "waiting" ? "New requests appear here and in your notifications." : undefined} />
            ) : (
              <ul className="divide-y divide-slate-100">
                {list.map((r) => (
                  <li key={r.id}>
                    <button type="button" onClick={() => setOpenId(r.id)} className="flex min-h-[44px] w-full items-center gap-3 rounded-lg px-2 py-3 text-left hover:bg-slate-50 focus:outline-none focus:ring-2 focus:ring-brand-200">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-sm font-medium text-slate-800">{r.title}</p>
                        <p className="text-xs text-slate-500">
                          {r.moduleLabel}
                          {tab === "waiting" && <> · from {name(r.requesterUserId)}</>}
                          {r.status === "PENDING" && <> · level {r.levelIndex} of {r.levelCount}</>}
                          {" · "}{fmtInstantDate(r.createdAt)}
                          {r.onBehalfOf && <> · on behalf of {name(r.onBehalfOf)}</>}
                          {r.fallback && <> · no listed approver is available</>}
                        </p>
                        {r.description && <p className="mt-0.5 truncate text-xs text-slate-400">{r.description}</p>}
                      </div>
                      {r.status === "PENDING" && r.dueAt && new Date(r.dueAt) < new Date() && <Badge tone="red">Overdue</Badge>}
                      <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                      <ChevronRight size={16} className="shrink-0 text-slate-400" aria-hidden />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        )}
      </div>

      {openId && <ApprovalDrawer id={openId} onClose={() => setOpenId(null)} onChanged={load} />}
    </div>
  );
}

function ApprovalDrawer({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged: () => Promise<void> }) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [busy, setBusy] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const load = useCallback(async () => {
    try {
      setDetail(await api<Detail>(`/api/approvals/${encodeURIComponent(id)}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [id]);
  useEffect(() => { void load(); }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCloseRef.current();
    window.addEventListener("keydown", onKey);
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus?.();
    };
  }, []);

  async function act(action: "approve" | "reject" | "cancel") {
    if (busy) return;
    if ((action === "reject" || action === "cancel") && !comment.trim()) {
      setError(action === "reject" ? "Add a comment explaining the rejection" : "Give a reason for cancelling");
      return;
    }
    if (action === "cancel" && !window.confirm("Cancel this request?")) return;
    setBusy(true);
    setError(null);
    try {
      await post(`/api/approvals/${encodeURIComponent(id)}`, action === "cancel" ? { action, reason: comment } : { action, comment: comment || undefined });
      toast.success(action === "approve" ? "Approved" : action === "reject" ? "Rejected" : "Cancelled");
      setComment("");
      await Promise.all([load(), onChanged()]);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed");
    } finally {
      setBusy(false);
    }
  }

  const r = detail?.request;
  const person = (uid: string | null | undefined) => (uid ? detail?.people[uid]?.name ?? "Former user" : "—");
  const stepState = (step: Step) => {
    if (!r) return { label: "", tone: "slate" as const };
    if (step.skipped) return { label: "Skipped", tone: "slate" as const };
    const decided = r.actions.find((a) => a.level === step.level && (a.decision === "APPROVED" || a.decision === "REJECTED"));
    if (decided) return { label: decided.decision, tone: statusTone(decided.decision) };
    if (r.status === "PENDING" && step.level === r.currentLevel) return { label: "Waiting", tone: "amber" as const };
    if (r.status === "PENDING" && step.level > r.currentLevel) return { label: "Not started", tone: "slate" as const };
    return { label: "Not needed", tone: "slate" as const };
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={onClose} />
      <div ref={panelRef} tabIndex={-1} role="dialog" aria-modal="true" aria-label={r?.title ?? "Approval request"} className="relative flex h-full w-full max-w-lg flex-col bg-white shadow-xl outline-none">
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
          <h2 className="truncate text-sm font-semibold text-slate-800">{r?.title ?? "Approval request"}</h2>
          <button type="button" aria-label="Close" onClick={onClose} className="flex h-11 w-11 items-center justify-center rounded-lg text-slate-400 hover:bg-slate-100 hover:text-slate-600"><X size={18} /></button>
        </div>
        <div className="flex-1 space-y-4 overflow-y-auto p-4">
          {!detail && !error && <Spinner />}
          {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-600">{error}</p>}
          {r && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="brand">{r.moduleLabel}</Badge>
                <Badge tone={statusTone(r.status)}>{r.status}</Badge>
                {r.isDefaultPolicy && <Badge>Default chain</Badge>}
              </div>
              <dl className="grid grid-cols-2 gap-3 text-sm">
                <div><dt className="text-xs text-slate-500">Raised by</dt><dd className="font-medium text-slate-800">{person(r.requesterUserId)}</dd></div>
                <div><dt className="text-xs text-slate-500">Raised on</dt><dd className="text-slate-800">{fmtInstantDate(r.createdAt)}</dd></div>
                {r.days != null && <div><dt className="text-xs text-slate-500">Days</dt><dd className="text-slate-800">{r.days}</dd></div>}
                {r.amount != null && <div><dt className="text-xs text-slate-500">Amount</dt><dd className="text-slate-800">{Number(r.amount).toLocaleString("en-IN")}</dd></div>}
                {r.dueAt && r.status === "PENDING" && <div><dt className="text-xs text-slate-500">Due</dt><dd className="text-slate-800">{fmtInstantDate(r.dueAt)}</dd></div>}
                {r.decidedAt && <div><dt className="text-xs text-slate-500">Decided on</dt><dd className="text-slate-800">{fmtInstantDate(r.decidedAt)}</dd></div>}
              </dl>
              {r.description && <p className="text-sm text-slate-600">{r.description}</p>}

              <section aria-label="Approval chain">
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-slate-500">Approval chain</h3>
                <ol className="space-y-2">
                  {r.steps.map((step) => {
                    const state = stepState(step);
                    const actions = r.actions.filter((a) => a.level === step.level);
                    return (
                      <li key={step.level} className={cn("rounded-lg border p-3", r.status === "PENDING" && step.level === r.currentLevel && !step.skipped ? "border-amber-300 bg-amber-50/50" : "border-slate-200")}>
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <p className="text-sm font-medium text-slate-800">Level {step.level} · {step.fallback ? "Administrators (fallback)" : step.typeLabel}{step.role ? ` (${step.role})` : step.roles?.length ? ` (${step.roles.join(" / ")})` : ""}</p>
                            <p className="text-xs text-slate-500">{step.userIds.length ? step.userIds.map(person).join(", ") : step.note ?? "Nobody"}</p>
                            {step.slaHours && <p className="text-[11px] text-slate-400">SLA {step.slaHours} h</p>}
                          </div>
                          <Badge tone={state.tone}>{state.label}</Badge>
                        </div>
                        {actions.map((a) => (
                          <div key={a.id} className="mt-2 border-t border-slate-100 pt-2 text-xs text-slate-600">
                            <span className="font-medium">{person(a.actorUserId)}</span>
                            {a.onBehalfOf && <> for {person(a.onBehalfOf)}</>} · {a.decision.toLowerCase()} · {fmtInstantDate(a.createdAt)}
                            {a.comment && <p className="mt-0.5 whitespace-pre-wrap text-slate-500">“{a.comment}”</p>}
                          </div>
                        ))}
                      </li>
                    );
                  })}
                </ol>
              </section>
            </>
          )}
        </div>
        {r && r.status === "PENDING" && (detail.canDecide || detail.canCancel) && (
          <div className="space-y-3 border-t border-slate-100 p-4">
            {detail.canDecide && detail.onBehalfOf && <p className="text-xs text-slate-500">You are deciding on behalf of {person(detail.onBehalfOf)}.</p>}
            {detail.canDecide && detail.fallback && <p className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900">None of this level&apos;s approvers can decide it any more (they left, were deactivated or already approved an earlier level), so you decide it as an administrator. This is recorded in the audit log.</p>}
            <Field label={detail.canDecide ? "Comment (required to reject)" : "Reason for cancelling"}>
              <textarea className="input" rows={3} maxLength={1000} value={comment} onChange={(e) => setComment(e.target.value)} />
            </Field>
            <div className="flex flex-wrap justify-end gap-2">
              {detail.canCancel && <button type="button" className="btn-secondary min-h-[44px]" disabled={busy} onClick={() => act("cancel")}>Cancel request</button>}
              {detail.canDecide && (
                <>
                  <button type="button" className="btn-danger min-h-[44px]" disabled={busy} onClick={() => act("reject")}><X size={15} /> Reject</button>
                  <button type="button" className="btn-primary min-h-[44px]" disabled={busy} onClick={() => act("approve")}><Check size={15} /> Approve</button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
