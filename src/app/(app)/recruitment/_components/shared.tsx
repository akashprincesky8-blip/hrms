"use client";

import { useCallback, useEffect, useState } from "react";

export type Tone = "slate" | "green" | "red" | "amber" | "brand" | "blue";

export interface Viewer {
  canRaise: boolean; canManage: boolean; showPay: boolean; wide: boolean; plantLimited: boolean; role: string;
  canView: boolean; canSeeOffers: boolean; canInterview: boolean;
}
export interface Option { id: string; name: string }

export const REQUISITION_TONE: Record<string, Tone> = {
  DRAFT: "slate", PENDING: "amber", APPROVED: "green", REJECTED: "red", CANCELLED: "slate", FILLED: "blue", CLOSED: "slate",
};
export const STAGE_TONE: Record<string, Tone> = {
  APPLIED: "slate", SCREENING: "brand", INTERVIEW: "amber", OFFER: "blue", HIRED: "green", REJECTED: "red",
};
export const OFFER_TONE: Record<string, Tone> = {
  DRAFT: "slate", PENDING: "amber", APPROVED: "brand", REJECTED: "red", SENT: "blue", ACCEPTED: "green",
  DECLINED: "red", WITHDRAWN: "slate", EXPIRED: "slate", CONVERTED: "green",
};
export const RESULT_TONE: Record<string, Tone> = { PENDING: "amber", PASS: "green", FAIL: "red", HOLD: "blue", NO_SHOW: "slate" };
export const RESULT_LABEL: Record<string, string> = { PENDING: "Pending", PASS: "Pass", FAIL: "Fail", HOLD: "On hold", NO_SHOW: "No show" };
export const MODE_LABEL: Record<string, string> = { IN_PERSON: "In person", VIDEO: "Video", PHONE: "Phone" };
export const EMPLOYMENT_TYPES = [["PERMANENT", "Permanent"], ["CONTRACT", "Contract"], ["INTERN", "Intern"], ["TRAINEE", "Trainee"]] as const;

/** Load JSON from an API with loading/error state; `reload` refetches. */
export function useLoad<T>(url: string | null, fetcher: (url: string) => Promise<T>) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const reload = useCallback(async () => {
    if (!url) return;
    setLoading(true);
    try {
      setData(await fetcher(url));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Failed to load");
    }
    setLoading(false);
  }, [url, fetcher]);
  useEffect(() => {
    const timer = setTimeout(() => void reload(), 200);
    return () => clearTimeout(timer);
  }, [reload]);
  return { data, error, loading, reload };
}

export function ErrorNote({ message }: { message: string | null }) {
  if (!message) return null;
  return <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{message}</p>;
}

export function Pills<T extends string>({ value, onChange, options, label }: { value: T; onChange: (value: T) => void; options: readonly (readonly [T, string])[]; label: string }) {
  return (
    <div className="flex flex-wrap gap-1" role="radiogroup" aria-label={label}>
      {options.map(([key, text]) => (
        <button key={key || "all"} type="button" role="radio" aria-checked={value === key} onClick={() => onChange(key)}
          className={value === key ? "rounded-lg bg-brand-600 px-3 py-1.5 text-xs font-medium text-white" : "rounded-lg bg-slate-100 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200"}>
          {text}
        </button>
      ))}
    </div>
  );
}

/** "2026-12-24T10:30" in the browser's zone, for datetime-local inputs. */
export function localDateTime(value: string | Date): string {
  const d = new Date(value);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function fmtDateTime(value: string | Date): string {
  return new Date(value).toLocaleString("en-IN", { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
}
