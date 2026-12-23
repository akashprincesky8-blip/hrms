"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { UserPlus } from "lucide-react";
import { api } from "@/lib/client";
import { Spinner } from "@/components/ui";
import { cn } from "@/lib/utils";
import { ErrorNote, useLoad } from "./_components/shared";
import { RequisitionsTab, type RequisitionsView } from "./_components/requisitions";
import { OpeningsTab } from "./_components/openings";
import { CandidatesTab } from "./_components/candidates";
import { InterviewsTab } from "./_components/interviews";
import { OffersTab } from "./_components/offers";

type Tab = "requisitions" | "openings" | "candidates" | "interviews" | "offers";
const LABELS: Record<Tab, string> = { requisitions: "Requisitions", openings: "Openings", candidates: "Candidates", interviews: "Interviews", offers: "Offers" };
const fetcher = (url: string) => api<RequisitionsView>(url);

export default function RecruitmentPage() {
  const { data, error, loading, reload } = useLoad("/api/recruitment/requisitions", fetcher);
  const [tab, setTab] = useState<Tab | null>(null);
  const [openingFor, setOpeningFor] = useState<string | null>(null);
  const [offerFor, setOfferFor] = useState<string | null>(null);
  const [openingId, setOpeningId] = useState("");
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const viewer = data?.viewer;

  const tabs = useMemo<Tab[]>(() => {
    if (!viewer) return [];
    const list: Tab[] = [];
    if (viewer.canRaise || viewer.canView) list.push("requisitions");
    if (viewer.canView) list.push("openings", "candidates");
    if (viewer.canView || viewer.canInterview) list.push("interviews");
    if (viewer.canSeeOffers) list.push("offers");
    return list;
  }, [viewer]);

  // Deep link: /recruitment?tab=interviews
  useEffect(() => {
    if (!tabs.length || tab) return;
    const wanted = new URLSearchParams(window.location.search).get("tab") as Tab | null;
    setTab(wanted && tabs.includes(wanted) ? wanted : tabs[0]);
  }, [tabs, tab]);

  const go = useCallback((next: Tab) => {
    setTab(next);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", next);
    window.history.replaceState(null, "", url);
  }, []);

  function onTabKey(e: KeyboardEvent, index: number) {
    const last = tabs.length - 1;
    const next = e.key === "ArrowRight" ? (index === last ? 0 : index + 1) : e.key === "ArrowLeft" ? (index === 0 ? last : index - 1) : e.key === "Home" ? 0 : e.key === "End" ? last : null;
    if (next === null) return;
    e.preventDefault();
    go(tabs[next]);
    tabRefs.current[next]?.focus();
  }

  const clearOfferFor = useCallback(() => setOfferFor(null), []);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><UserPlus size={18} /> Recruitment</h1>
        <p className="text-sm text-slate-500">Approved requisitions open positions; candidates move through interviews to an approved offer and joining</p>
      </div>

      <ErrorNote message={error} />
      {loading && !data && <Spinner />}

      {data && tabs.length > 0 && tab && (
        <>
          <div className="flex flex-wrap gap-1" role="tablist" aria-label="Recruitment">
            {tabs.map((value, index) => (
              <button key={value} ref={(el) => { tabRefs.current[index] = el; }} role="tab" id={`tab-${value}`} aria-controls={`panel-${value}`} aria-selected={tab === value} tabIndex={tab === value ? 0 : -1}
                onKeyDown={(e) => onTabKey(e, index)} onClick={() => go(value)}
                className={cn("rounded-lg px-3 py-1.5 text-xs font-medium", tab === value ? "bg-brand-600 text-white" : "bg-slate-100 text-slate-600 hover:bg-slate-200")}>
                {LABELS[value]}
              </button>
            ))}
          </div>
          <div role="tabpanel" id={`panel-${tab}`} aria-labelledby={`tab-${tab}`}>
            {tab === "requisitions" && <RequisitionsTab view={data} reload={reload} onOpenPosition={(id) => { setOpeningFor(id); go("openings"); }} />}
            {tab === "openings" && <OpeningsTab createFor={openingFor} onCreated={() => { setOpeningFor(null); void reload(); }} onViewCandidates={(id) => { setOpeningId(id); go("candidates"); }} />}
            {tab === "candidates" && <CandidatesTab openingId={openingId} setOpeningId={setOpeningId} onMakeOffer={(id) => { setOfferFor(id); go("offers"); }} />}
            {tab === "interviews" && <InterviewsTab defaultMine={!viewer?.canManage} />}
            {tab === "offers" && <OffersTab createFor={offerFor} onDone={clearOfferFor} />}
          </div>
        </>
      )}
    </div>
  );
}
