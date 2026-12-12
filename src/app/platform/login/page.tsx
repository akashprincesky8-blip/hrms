"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";
import { post } from "@/lib/client";
import Link from "next/link";
export default function PlatformLogin() {
  const router = useRouter();
  const [email, setEmail] = useState(""), [password, setPassword] = useState(""), [error, setError] = useState(""), [busy, setBusy] = useState(false);
  async function login(e: React.FormEvent) {
    e.preventDefault(); setError(""); setBusy(true);
    try { await post("/api/platform/login", { email, password }); router.replace("/platform"); router.refresh(); }
    catch (err) { setError(err instanceof Error ? err.message : "Sign-in failed"); setBusy(false); }
  }
  return <main className="flex min-h-screen items-center justify-center bg-slate-100 px-4"><div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-8 shadow-lg">
    <p className="text-xs font-bold uppercase tracking-widest text-teal-700">Nypun HRMS</p><h1 className="mt-2 text-2xl font-bold text-slate-900">Platform admin</h1><p className="mt-1 text-sm text-slate-500">A separate sign-in for platform administrators.</p>
    <form onSubmit={login} className="mt-6 space-y-4"><label className="block text-sm font-medium">Email<input className="input mt-1" type="email" required value={email} onChange={e => setEmail(e.target.value)} autoComplete="username" /></label>
    <label className="block text-sm font-medium">Password<input className="input mt-1" type="password" required value={password} onChange={e => setPassword(e.target.value)} autoComplete="current-password" /></label>
    {error && <p role="alert" className="text-sm text-red-600">{error}</p>}<button disabled={busy} className="w-full rounded-lg bg-teal-700 px-4 py-2.5 font-semibold text-white hover:bg-teal-800 disabled:opacity-50">{busy ? "Signing in…" : "Sign in"}</button></form>
    <Link href="/login" className="mt-5 inline-block text-sm text-teal-700 underline">Organization sign-in</Link>
  </div></main>;
}
