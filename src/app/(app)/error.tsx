"use client";

import { useEffect } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

export default function AppError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[app]", error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center p-6 text-center">
      <span className="rounded-2xl bg-amber-50 p-5 text-amber-600">
        <AlertTriangle size={36} />
      </span>
      <h2 className="mt-4 text-lg font-bold text-slate-800">Something went wrong</h2>
      <p className="mt-1 max-w-sm text-sm text-slate-500">
        The page hit an unexpected error. Your data is safe — try again, and if it keeps
        happening, sign out and back in.
      </p>
      {error.digest && <p className="mt-2 text-[11px] text-slate-400">ref: {error.digest}</p>}
      <button onClick={reset} className="btn-primary mt-6">
        <RotateCcw size={15} /> Try again
      </button>
    </div>
  );
}
