"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, Printer } from "lucide-react";
import { api } from "@/lib/client";
import { Badge, Spinner } from "@/components/ui";
import { fmtDate } from "@/lib/utils";

interface Data {
  letter: {
    id: string; kind: string; refNo: string; subject: string; body: string | null; bodyHidden?: boolean; issuedOn: string; recipient: string | null; issuedBy?: string | null;
    employee: { id: string; employeeCode: string; name: string; designation: string | null; plant: string | null } | null;
  };
  company: { name: string };
  links: { case: string | null };
}

/**
 * Printable issued letter. The stored text is rendered as text (React
 * escapes it), never as HTML, so a template cannot inject markup.
 */
export default function LetterPage() {
  const { id } = useParams<{ id: string }>();
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<Data>(`/api/letters/${encodeURIComponent(id)}`).then(setData).catch((e) => setError(e instanceof Error ? e.message : "Failed to load"));
  }, [id]);

  if (error) return <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>;
  if (!data) return <Spinner />;
  const l = data.letter;
  return (
    <div className="space-y-4">
      {/* A letter can run over several pages: let it flow instead of the fixed single-page print area. */}
      <style>{"@media print { .letter-print { position: absolute !important; } @page { margin: 18mm; } }"}</style>
      <div className="flex flex-wrap items-center justify-between gap-2 print:hidden">
        <div className="flex flex-wrap items-center gap-2">
          <Link href={data.links.case ?? "/letters"} className="btn-secondary"><ArrowLeft size={14} /> {data.links.case ? "Case" : "Letters"}</Link>
          <Badge tone="brand">{l.kind.replace(/_/g, " ").toLowerCase()}</Badge>
          {l.issuedBy && <span className="text-xs text-slate-500">Issued by {l.issuedBy}</span>}
        </div>
        <button type="button" className="btn-primary" onClick={() => window.print()}><Printer size={14} /> Print</button>
      </div>

      <article className="print-area letter-print mx-auto max-w-3xl rounded-xl border border-slate-200 bg-white p-8 text-slate-900 shadow-card print:max-w-none print:rounded-none print:border-0 print:p-0 print:shadow-none">
        <header className="mb-6 flex flex-wrap items-start justify-between gap-2 border-b border-slate-200 pb-3">
          <p className="text-lg font-semibold">{data.company.name}</p>
          <div className="text-right text-xs text-slate-600">
            <p>Ref: {l.refNo}</p>
            <p>Date: {fmtDate(l.issuedOn)}</p>
          </div>
        </header>
        {(l.employee || l.recipient) && (
          <p className="mb-4 text-sm">
            To: {l.employee ? `${l.employee.name} (${l.employee.employeeCode})${l.employee.designation ? `, ${l.employee.designation}` : ""}${l.employee.plant ? `, ${l.employee.plant}` : ""}` : l.recipient}
          </p>
        )}
        <h1 className="mb-4 text-base font-semibold">{l.subject}</h1>
        {l.bodyHidden ? (
          <p className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">The text of this letter states pay and is not shown to you.</p>
        ) : (
          <div className="whitespace-pre-wrap break-words font-serif text-[15px] leading-relaxed">{l.body}</div>
        )}
      </article>
    </div>
  );
}
