"use client";

import Link from "next/link";
import { Home, SearchX } from "lucide-react";

export default function NotFound() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-slate-50 p-6 text-center">
      <span className="rounded-2xl bg-brand-50 p-5 text-brand-600">
        <SearchX size={40} />
      </span>
      <h1 className="mt-4 text-3xl font-bold text-slate-800">Page not found</h1>
      <p className="mt-1 max-w-sm text-sm text-slate-500">
        The page you are looking for does not exist or was moved.
      </p>
      <Link href="/dashboard" className="btn-primary mt-6">
        <Home size={15} /> Back to dashboard
      </Link>
    </div>
  );
}
