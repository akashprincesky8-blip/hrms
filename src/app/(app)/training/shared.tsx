"use client";

import { useState, type ReactNode } from "react";

/** Client-side shapes of the training API responses and small shared helpers. */

export type Tone = "slate" | "green" | "red" | "amber" | "brand" | "blue";

export interface Named { id: string; name: string }
export interface Employee {
  id: string; employeeCode: string; firstName: string; lastName: string; status?: string;
  department?: Named | null; location?: Named | null;
}
export interface Program {
  id: string; title: string; category: string; description: string | null; durationHrs: number; isMandatory: boolean;
  validityMonths: number | null; skillId: string | null; provider: string | null; locationId: string | null; isActive: boolean;
  skill?: { id: string; name: string; targetLevel: number } | null; location?: Named | null;
  counts?: { open: number; nominated: number; certified: number };
}
export interface TrainingSession {
  id: string; programId: string; locationId: string | null; startsAt: string; endsAt: string; venue: string | null; trainer: string | null;
  capacity: number; status: string; seatsTaken?: number; seatsLeft?: number; program?: { id: string; title: string } | null;
  location?: Named | null; mine?: { id: string; status: string } | null;
}
export interface Assignment {
  id: string; programId: string; employeeId: string; sessionId: string | null; status: string; dueDate: string | null; completedAt: string | null;
  score: number | null; attended: boolean | null; approvalRequestId: string | null;
  employee: Employee; program: { id: string; title: string; validityMonths: number | null; isMandatory: boolean };
  session: { id: string; startsAt: string; endsAt: string; venue: string | null; status: string } | null;
  approval: { id: string; status: string } | null;
  certificate: { id: string; certificateNo: string | null; certifiedOn: string | null; expiresOn: string | null; state: string } | null;
  retrainDue: boolean;
}
export interface Certificate {
  id: string; employeeId: string; programId: string; certificateNo: string | null; certifiedOn: string | null; expiresOn: string | null;
  score: number | null; documentId: string | null; supersededAt: string | null; state: string; employee: Employee; program: { id: string; title: string } | null;
}
export interface Viewer { employeeId: string | null; scope: string; canManage: boolean; canNominate: boolean; leadDays: number }

export const STATUS_LABELS: Record<string, string> = {
  NOMINATED: "Awaiting approval", ASSIGNED: "Assigned", COMPLETED: "Completed", FAILED: "Failed", ABSENT: "Absent", REJECTED: "Rejected", CANCELLED: "Cancelled",
};
export const statusTone = (status: string): Tone =>
  status === "COMPLETED" ? "green" : status === "FAILED" || status === "ABSENT" ? "red" : status === "NOMINATED" ? "amber" : status === "ASSIGNED" ? "brand" : "slate";
export const certTone = (state: string): Tone => (state === "VALID" ? "green" : state === "DUE" ? "amber" : state === "EXPIRED" ? "red" : "slate");
export const CERT_LABELS: Record<string, string> = { VALID: "Valid", DUE: "Renewal due", EXPIRED: "Expired", SUPERSEDED: "Superseded" };
/** Display names for the skill category codes (SKILL_CATEGORIES in src/lib/training.ts). */
export const SKILL_CATEGORY_LABELS: Record<string, string> = {
  MACHINE_OPS: "Machine operation", SAFETY: "Safety", QUALITY: "Quality", IT: "IT", SOFT: "Soft skills", GENERAL: "General",
};
export const categoryLabel = (code: string) => SKILL_CATEGORY_LABELS[code] ?? code;
export const seats = (n: number) => `${n} ${n === 1 ? "seat" : "seats"}`;
export const personName = (e: { firstName: string; lastName: string }) => `${e.firstName} ${e.lastName}`;

export function useSubmit(onDone: () => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(fn: () => Promise<unknown>) {
    setBusy(true); setError(null);
    try { await fn(); onDone(); } catch (e) { setError(e instanceof Error ? e.message : "Request failed"); } finally { setBusy(false); }
  }
  return { busy, error, run, errorView: error ? <p role="alert" className="text-xs text-red-600">{error}</p> : null };
}

export function Notice({ error, message }: { error: string | null; message?: string | null }) {
  return (
    <>
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {message && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-700">{message}</p>}
    </>
  );
}

export function Table({ head, children, minWidth = 720 }: { head: ReactNode[]; children: ReactNode; minWidth?: number }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full" style={{ minWidth }}>
        <thead className="border-b border-slate-100"><tr>{head.map((h, i) => <th key={i} className="th">{h}</th>)}</tr></thead>
        <tbody className="divide-y divide-slate-50">{children}</tbody>
      </table>
    </div>
  );
}

/** Wall-clock "YYYY-MM-DDTHH:mm" of an instant in a timezone, for datetime-local inputs. */
export function toLocalInput(instant: string, timeZone: string) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(new Date(instant)).map((p) => [p.type, p.value]));
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}`;
}
