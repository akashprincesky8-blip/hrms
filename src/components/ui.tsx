"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

// ---------- Shared toast notifications ----------
//
// One lightweight, dependency-free channel for feedback that must be seen even
// when the inline banner is off-screen (or absent). Call `toast.error(...)` /
// `toast.success(...)` from anywhere; `<ToastHost />` (mounted in the root
// layout) renders and expires the queue. Calls made before the host mounts are
// dropped rather than thrown, so server-adjacent code never crashes.

type ToastKind = "error" | "success" | "info";
interface ToastItem { id: number; kind: ToastKind; message: string }
type ToastListener = (item: ToastItem) => void;

const toastListeners = new Set<ToastListener>();
let toastSeq = 0;

function dispatchToast(kind: ToastKind, message: string) {
  const item: ToastItem = { id: ++toastSeq, kind, message };
  toastListeners.forEach((listener) => listener(item));
}

export const toast = {
  error: (message: string) => dispatchToast("error", message),
  success: (message: string) => dispatchToast("success", message),
  info: (message: string) => dispatchToast("info", message),
};

const TOAST_MS = 5000;

export function ToastHost() {
  const [items, setItems] = useState<ToastItem[]>([]);
  const timers = useRef<number[]>([]);

  useEffect(() => {
    const listener: ToastListener = (item) => {
      setItems((prev) => [...prev.slice(-3), item]);
      const timer = window.setTimeout(() => {
        setItems((prev) => prev.filter((existing) => existing.id !== item.id));
      }, TOAST_MS);
      timers.current.push(timer);
    };
    toastListeners.add(listener);
    const pending = timers.current;
    return () => {
      toastListeners.delete(listener);
      pending.forEach((timer) => window.clearTimeout(timer));
    };
  }, []);

  if (items.length === 0) return null;
  return (
    <div aria-live="polite" className="pointer-events-none fixed right-4 top-4 z-[100] flex w-[min(92vw,360px)] flex-col gap-2">
      {items.map((item) => (
        <div
          key={item.id}
          role="status"
          className={cn(
            "pointer-events-auto rounded-xl border px-4 py-3 text-sm shadow-lg",
            item.kind === "error" && "border-red-200 bg-red-50 text-red-700",
            item.kind === "success" && "border-emerald-200 bg-emerald-50 text-emerald-700",
            item.kind === "info" && "border-slate-200 bg-white text-slate-700",
          )}
        >
          {item.message}
        </div>
      ))}
    </div>
  );
}

export function Card({ children, className, title, subtitle, action }: {
  children?: ReactNode;
  className?: string;
  title?: string;
  subtitle?: string;
  action?: ReactNode;
}) {
  return (
    <div className={cn("rounded-xl border border-slate-200 bg-white shadow-card", className)}>
      {(title || action) && (
        <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 py-3">
          <div>
            {title && <h3 className="text-sm font-semibold text-slate-800">{title}</h3>}
            {subtitle && <p className="mt-0.5 text-xs text-slate-500">{subtitle}</p>}
          </div>
          {action}
        </div>
      )}
      <div className="p-4">{children}</div>
    </div>
  );
}

export function Badge({ children, tone = "slate" }: {
  children: ReactNode;
  tone?: "slate" | "green" | "red" | "amber" | "brand" | "blue";
}) {
  const tones: Record<string, string> = {
    slate: "bg-slate-100 text-slate-700",
    green: "bg-emerald-100 text-emerald-700",
    red: "bg-red-100 text-red-700",
    amber: "bg-amber-100 text-amber-800",
    brand: "bg-brand-100 text-brand-700",
    blue: "bg-sky-100 text-sky-700",
  };
  return (
    <span className={cn("inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium", tones[tone])}>
      {children}
    </span>
  );
}

export function Modal({ open, onClose, title, children, wide }: {
  open: boolean;
  onClose: () => void;
  title: string;
  children: ReactNode;
  wide?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // Callers pass inline arrow functions, so onClose changes on every render.
  // Keep it in a ref: if the effect depended on it, each keystroke in a form
  // inside the modal would re-run the effect and steal focus from the input.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onCloseRef.current();
    window.addEventListener("keydown", onKey);
    // Lock background scroll (mobile) and move focus into the dialog so
    // keyboard/screen-reader users land inside it; restore on close.
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const previouslyFocused = document.activeElement as HTMLElement | null;
    panelRef.current?.focus();
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = previousOverflow;
      previouslyFocused?.focus?.();
    };
  }, [open]);

  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
      <div className="absolute inset-0 bg-slate-900/50 backdrop-blur-sm" onClick={onClose} />
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={cn("relative max-h-[90vh] w-full overflow-auto rounded-xl bg-white shadow-xl outline-none", wide ? "max-w-3xl" : "max-w-lg")}
      >
        <div className="sticky top-0 flex items-center justify-between border-b border-slate-100 bg-white px-4 py-3">
          <h3 className="text-sm font-semibold text-slate-800">{title}</h3>
          <button type="button" aria-label="Close dialog" onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600">
            <X size={16} />
          </button>
        </div>
        <div className="p-4">{children}</div>
      </div>
    </div>
  );
}

export function Field({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) {
  return (
    <label className="block">
      <span className="mb-1 block text-xs font-medium text-slate-600">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-slate-400">{hint}</span>}
    </label>
  );
}

export function Spinner({ label }: { label?: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center justify-center gap-2 py-10 text-sm text-slate-500">
      <span className="h-4 w-4 animate-spin rounded-full border-2 border-slate-300 border-t-brand-600" />
      {label ?? "Loading..."}
    </div>
  );
}

export function EmptyState({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="py-10 text-center">
      <p className="text-sm font-medium text-slate-600">{title}</p>
      {hint && <p className="mt-1 text-xs text-slate-400">{hint}</p>}
    </div>
  );
}

export function StatCard({ label, value, tone = "brand", hint }: {
  label: string;
  value: string | number;
  tone?: "brand" | "green" | "amber" | "red";
  hint?: string;
}) {
  const tones: Record<string, string> = {
    brand: "from-brand-600 to-brand-800",
    green: "from-emerald-500 to-emerald-700",
    amber: "from-amber-500 to-amber-600",
    red: "from-red-500 to-red-700",
  };
  return (
    <div className={cn("rounded-xl bg-gradient-to-br p-4 text-white shadow-card", tones[tone])}>
      <p className="text-xs font-medium opacity-80">{label}</p>
      <p className="mt-1 text-2xl font-bold">{value}</p>
      {hint && <p className="mt-0.5 text-[11px] opacity-75">{hint}</p>}
    </div>
  );
}

export function statusTone(status: string): "slate" | "green" | "red" | "amber" | "brand" | "blue" {
  switch (status) {
    case "PRESENT":
    case "APPROVED":
      return "green";
    case "LATE":
    case "PENDING":
    case "AUTO_DRAFT":
      return "amber";
    case "ABSENT":
    case "REJECTED":
      return "red";
    case "ON_LEAVE":
    case "WEEK_OFF":
    case "HOLIDAY":
      return "blue";
    case "HALF_DAY":
      return "amber";
    default:
      return "slate";
  }
}
