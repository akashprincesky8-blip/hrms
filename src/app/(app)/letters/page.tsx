"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { Search, Settings2 } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { IssueLetterButton } from "./issue-letter";

interface Row {
  id: string; kind: string; refNo: string; subject: string; issuedOn: string; recipient: string | null;
  employee: { id: string; employeeCode: string; name: string } | null;
}
interface Data { letters: Row[]; viewer: { canManage: boolean; employeeId: string | null } }

/** Issued letters: the viewer's own, plus (letters.manage / disciplinary.view) the ones they may see. */
export default function LettersPage() {
  const [q, setQ] = useState("");
  const [mine, setMine] = useState(false);
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (q.trim()) params.set("q", q.trim());
    if (mine) params.set("mine", "1");
    try {
      setData(await api<Data>(`/api/letters?${params}`));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
  }, [q, mine]);
  useEffect(() => { const t = setTimeout(load, 200); return () => clearTimeout(t); }, [load]);

  const manage = data?.viewer.canManage;
  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-800">Letters</h1>
          <p className="text-sm text-slate-500">{manage ? "Letters issued by the company" : "Letters issued to you"}</p>
        </div>
        {manage && (
          <div className="flex flex-wrap gap-2">
            <Link href="/settings/letters" className="btn-secondary"><Settings2 size={15} /> Templates</Link>
            <IssueLetterButton onIssued={() => void load()} />
          </div>
        )}
      </div>
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      <div className="flex flex-wrap items-center gap-3">
        <div className="relative min-w-[200px] flex-1">
          <Search size={15} className="absolute left-3 top-2.5 text-slate-400" aria-hidden />
          <input aria-label="Search letters" placeholder="Search reference or subject..." className="input pl-9" value={q} onChange={(e) => setQ(e.target.value)} />
        </div>
        {manage && data?.viewer.employeeId && (
          <label className="flex items-center gap-2 text-sm text-slate-600"><input type="checkbox" checked={mine} onChange={(e) => setMine(e.target.checked)} /> Only mine</label>
        )}
      </div>
      <Card>
        {!data ? <Spinner /> : data.letters.length === 0 ? <EmptyState title="No letters" /> : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[640px]">
              <thead className="border-b border-slate-100">
                <tr><th className="th">Reference</th><th className="th">Subject</th><th className="th">To</th><th className="th">Issued</th><th className="th"></th></tr>
              </thead>
              <tbody className="divide-y divide-slate-50">
                {data.letters.map((l) => (
                  <tr key={l.id} className="hover:bg-slate-50/60">
                    <td className="td"><p className="font-medium">{l.refNo}</p><Badge>{l.kind.replace(/_/g, " ").toLowerCase()}</Badge></td>
                    <td className="td text-sm">{l.subject}</td>
                    <td className="td text-sm">{l.employee ? `${l.employee.name} (${l.employee.employeeCode})` : l.recipient ?? "-"}</td>
                    <td className="td text-sm">{fmtDate(l.issuedOn)}</td>
                    <td className="td text-right"><Link className="btn-secondary !px-2.5 !py-1.5" href={`/letters/${l.id}`}>Open</Link></td>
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
