"use client";

import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { Badge, Card, EmptyState, Spinner } from "@/components/ui";
import { fmtDate } from "@/lib/utils";
import { Notice, STATUS_LABELS, statusTone, Table, type Named } from "./shared";

interface Summary { id: string; title: string; locationId: string | null; required: number; compliant: number; missing: number; expired: number; percent: number }
interface Gap {
  employee: { id: string; employeeCode: string; firstName: string; lastName: string; locationId: string | null; departmentId: string | null };
  program: { id: string; title: string }; state: "MISSING" | "EXPIRED"; expiresOn: string | null;
  assignment: { status: string; dueDate: string | null; sessionId: string | null } | null;
}
interface Data { summary: Summary[]; gaps: Gap[]; locations: Named[]; departments: Named[]; on: string }

export function ComplianceTab() {
  const [programId, setProgramId] = useState("");
  const [locationId, setLocationId] = useState("");
  const [departmentId, setDepartmentId] = useState("");
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const params = new URLSearchParams();
    if (programId) params.set("programId", programId);
    if (locationId) params.set("locationId", locationId);
    if (departmentId) params.set("departmentId", departmentId);
    try { setData(await api<Data>(`/api/training/compliance?${params}`)); setError(null); } catch (e) { setError(e instanceof Error ? e.message : "Failed to load"); }
  }, [programId, locationId, departmentId]);
  useEffect(() => { void load(); }, [load]);
  const name = (list: Named[] | undefined, id: string | null) => (id ? list?.find((x) => x.id === id)?.name ?? "—" : "—");

  return (
    <div className="space-y-3">
      <Notice error={error} />
      <div className="flex flex-wrap gap-2">
        <select aria-label="Programme" className="input w-52" value={programId} onChange={(e) => setProgramId(e.target.value)}>
          <option value="">All mandatory programmes</option>
          {data?.summary.map((s) => <option key={s.id} value={s.id}>{s.title}</option>)}
        </select>
        <select aria-label="Plant" className="input w-44" value={locationId} onChange={(e) => setLocationId(e.target.value)}>
          <option value="">All plants</option>
          {data?.locations.map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </select>
        <select aria-label="Department" className="input w-44" value={departmentId} onChange={(e) => setDepartmentId(e.target.value)}>
          <option value="">All departments</option>
          {data?.departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
        </select>
      </div>
      <Card title="Mandatory programmes" subtitle="Compliant = holds a current certificate that has not expired">
        {!data ? <Spinner /> : data.summary.length === 0 ? <EmptyState title="No mandatory programmes" hint="Mark a programme as mandatory to track it here" /> : (
          <Table head={["Programme", "Required", "Compliant", "Missing", "Expired", "Coverage"]} minWidth={600}>
            {data.summary.map((s) => (
              <tr key={s.id}>
                <td className="td font-medium">{s.title}</td>
                <td className="td">{s.required}</td>
                <td className="td">{s.compliant}</td>
                <td className="td">{s.missing}</td>
                <td className="td">{s.expired}</td>
                <td className="td">
                  <div className="flex items-center gap-2">
                    <div className="h-2 w-24 overflow-hidden rounded-full bg-slate-100" aria-hidden><div className={`h-full ${s.percent >= 90 ? "bg-emerald-500" : s.percent >= 60 ? "bg-amber-500" : "bg-red-500"}`} style={{ width: `${s.percent}%` }} /></div>
                    <span className="text-xs text-slate-600">{s.percent}%</span>
                  </div>
                </td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
      <Card title="Employees missing a current certificate">
        {!data ? <Spinner /> : data.gaps.length === 0 ? <EmptyState title="Everyone is compliant" /> : (
          <Table head={["Employee", "Programme", "Gap", "In progress"]} minWidth={680}>
            {data.gaps.map((g) => (
              <tr key={`${g.employee.id}:${g.program.id}`}>
                <td className="td"><p className="font-medium">{g.employee.firstName} {g.employee.lastName}</p><p className="text-[11px] text-slate-500">{g.employee.employeeCode} · {name(data.departments, g.employee.departmentId)} · {name(data.locations, g.employee.locationId)}</p></td>
                <td className="td">{g.program.title}</td>
                <td className="td">{g.state === "EXPIRED" ? <Badge tone="red">Expired {fmtDate(g.expiresOn)}</Badge> : <Badge tone="amber">Never certified</Badge>}</td>
                <td className="td text-xs">{g.assignment ? <><Badge tone={statusTone(g.assignment.status)}>{STATUS_LABELS[g.assignment.status] ?? g.assignment.status}</Badge>{g.assignment.dueDate && <span className="ml-1 text-slate-500">due {fmtDate(g.assignment.dueDate)}</span>}</> : <span className="text-slate-400">Not assigned</span>}</td>
              </tr>
            ))}
          </Table>
        )}
      </Card>
    </div>
  );
}
