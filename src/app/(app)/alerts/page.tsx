"use client";

import { useCallback, useEffect, useState } from "react";
import { ExternalLink } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner, StatCard } from "@/components/ui";
import { fmtDate } from "@/lib/utils";

interface Item {
  kind: string; id: string; title: string; expiresOn: string; daysLeft: number; status: "EXPIRED" | "DUE"; leadDays: number; locationId: string | null;
  employee: { id: string; employeeCode: string; name: string } | null; contractor: { id: string; name: string } | null; alertedAt: string | null; link: string;
}
interface Data {
  on: string; policy: { documents: number; certificates: number; skills: number; licences: number; default: number };
  items: Item[]; summary: { expired: number; due: number; byKind: { kind: string; label: string; expired: number; due: number }[] };
  kinds: { value: string; label: string }[]; locations: { id: string; name: string }[];
}

export default function AlertsPage() {
  const [kind, setKind] = useState("");
  const [status, setStatus] = useState("");
  const [locationId, setLocationId] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (kind) params.set("kind", kind);
    if (status) params.set("status", status);
    if (locationId) params.set("locationId", locationId);
    try { setData(await api<Data>(`/api/alerts/expiries?${params}`)); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [kind, status, locationId]);
  useEffect(() => { void load(); }, [load]);

  const label = (value: string) => data?.kinds.find((k) => k.value === value)?.label ?? value;
  const plant = (id: string | null) => (id ? data?.locations.find((l) => l.id === id)?.name ?? "—" : "All plants");

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-bold text-slate-800">Expiry alerts</h1>
        <p className="text-sm text-slate-500">Documents, training certificates, skill certifications and contractor licences that have expired or expire soon</p>
      </div>
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {data && (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <StatCard label="Expired" value={data.summary.expired} tone="red" />
          <StatCard label="Due soon" value={data.summary.due} tone="amber" />
          {data.summary.byKind.filter((k) => k.expired + k.due > 0).slice(0, 2).map((k) => <StatCard key={k.kind} label={k.label} value={k.expired + k.due} hint={`${k.expired} expired · ${k.due} due`} />)}
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <select aria-label="Kind" className="input w-52" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">Everything</option>
          {data?.kinds.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
        </select>
        <select aria-label="Status" className="input w-40" value={status} onChange={(e) => setStatus(e.target.value)}>
          <option value="">Expired and due</option>
          <option value="EXPIRED">Expired</option>
          <option value="DUE">Due soon</option>
        </select>
        <select aria-label="Plant" className="input w-44" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
          <option value="">All plants</option>
          {data?.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
      </div>
      <Card subtitle={data ? `Due = within ${data.policy.documents} days (documents), ${data.policy.certificates} (certificates), ${data.policy.skills} (skills), ${data.policy.licences} (licences). Set in company settings.` : undefined} title="Items">
        {!data ? <Spinner /> : data.items.length === 0 ? <EmptyState title="Nothing expiring" hint="Items show here when they enter their alert window" /> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[760px]">
              <thead className="border-b border-slate-100">
                <tr><th className="th">Item</th><th className="th">Kind</th><th className="th">Owner</th><th className="th">Plant</th><th className="th">Expires</th><th className="th">Status</th><th className="th"></th></tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.items.map((i) => (
                  <tr key={`${i.kind}:${i.id}`} className="hover:bg-slate-50/60">
                    <td className="td font-medium">{i.title}</td>
                    <td className="td text-xs">{label(i.kind)}</td>
                    <td className="td text-xs">{i.employee ? <><p className="font-medium text-slate-700">{i.employee.name}</p><p className="text-slate-500">{i.employee.employeeCode}</p></> : i.contractor?.name ?? "—"}</td>
                    <td className="td text-xs">{plant(i.locationId)}</td>
                    <td className="td text-xs">{fmtDate(i.expiresOn)}</td>
                    <td className="td"><Badge tone={i.status === "EXPIRED" ? "red" : "amber"}>{i.status === "EXPIRED" ? `Expired ${-i.daysLeft} d ago` : i.daysLeft === 0 ? "Expires today" : `${i.daysLeft} d left`}</Badge></td>
                    <td className="td text-right"><a className="btn-secondary !px-2.5 !py-1.5" href={i.link} aria-label={`Open ${i.title}`}><ExternalLink size={13} /> Open</a></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
