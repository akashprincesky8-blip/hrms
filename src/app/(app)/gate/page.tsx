"use client";

import { useEffect, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { api } from "@/lib/client";
import { Spinner } from "@/components/ui";
import { cn } from "@/lib/utils";
import { type Capabilities, ErrorNote } from "./_parts/shared";
import { SecurityDesk } from "./_parts/desk";
import { MyVehicles, MyVisitors } from "./_parts/requests";

type Tab = "desk" | "visitors" | "vehicles";

/**
 * Visitors & vehicles. The security desk (gate.security) runs its plants'
 * day here; every employee invites visitors and requests vehicle passes
 * (gate.visitors.invite) and follows them through approval.
 */
export default function GatePage() {
  const [caps, setCaps] = useState<Capabilities | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("visitors");

  useEffect(() => {
    api<Capabilities>("/api/gate")
      .then((loaded) => { setCaps(loaded); if (loaded.desk) setTab("desk"); })
      .catch((e) => setError(e instanceof Error ? e.message : "Could not load"));
  }, []);

  const tabs: { key: Tab; label: string }[] = [
    ...(caps?.desk ? [{ key: "desk" as const, label: "Security desk" }] : []),
    { key: "visitors", label: "My visitors" },
    { key: "vehicles", label: "My vehicle passes" },
  ];

  return (
    <div className="space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-xl font-bold text-slate-800"><ShieldCheck size={18} /> Visitors & vehicles</h1>
        <p className="text-sm text-slate-500">Visitor invitations and vehicle passes go through approval; the security desk checks them in and out at the plant gate</p>
      </div>
      <ErrorNote message={error} />
      {!caps && !error && <Spinner />}
      {caps && (
        <>
          <div role="tablist" className="flex gap-1 border-b border-slate-200">
            {tabs.map((t) => (
              <button key={t.key} role="tab" aria-selected={tab === t.key} onClick={() => setTab(t.key)}
                className={cn("-mb-px border-b-2 px-3 py-2 text-sm font-medium", tab === t.key ? "border-brand-600 text-brand-700" : "border-transparent text-slate-500 hover:text-slate-700")}>
                {t.label}
              </button>
            ))}
          </div>
          {tab === "desk" && caps.desk && <SecurityDesk caps={caps} />}
          {tab === "visitors" && <MyVisitors caps={caps} />}
          {tab === "vehicles" && <MyVehicles caps={caps} />}
        </>
      )}
    </div>
  );
}
