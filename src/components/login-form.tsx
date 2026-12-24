"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { LogIn, Smartphone, Eye, EyeOff } from "lucide-react";
import { post, safeNextPath } from "@/lib/client";

/** Branded sign-in card. Rendered on /login and on / for unauthenticated visitors. */
export default function LoginForm() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [expired, setExpired] = useState(false);

  // Sent here by an API call that answered 401 (session expired or revoked).
  useEffect(() => {
    setExpired(new URLSearchParams(window.location.search).get("expired") === "1");
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await post<{ user: { mustChangePassword?: boolean; role?: string } }>("/api/auth/login", { email, password });
      // Honor the middleware's ?next= only for a same-origin path (never
      // //evil.com, /\\evil.com or back to /login).
      const nextParam = new URLSearchParams(window.location.search).get("next");
      const safeNext = safeNextPath(nextParam, window.location.origin) ?? "/dashboard";
      const home = result.user.role === "CONTRACTOR" ? "/supplier" : safeNext;
      router.replace(result.user.mustChangePassword ? "/change-password" : home);
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Login failed");
      setBusy(false);
    }
  }

  function fillDemo(role: string) {
    if (role === "admin") {
      setEmail("admin@nypunhrms.dev");
      setPassword("Admin@123");
    } else if (role === "hr") {
      setEmail("hr@nypunhrms.dev");
      setPassword("Hr@123");
    } else {
      setEmail("worker1@nypunhrms.dev");
      setPassword("Worker@123");
    }
  }

  return (
    <div className="flex min-h-screen items-center justify-center bg-gradient-to-br from-brand-800 via-brand-700 to-brand-900 p-4">
      <div className="w-full max-w-md">
        <div className="mb-6 text-center text-white">
          <div className="mx-auto mb-3 flex h-14 w-14 items-center justify-center rounded-2xl bg-white/10 text-2xl font-bold backdrop-blur">
            N
          </div>
          <h1 className="text-2xl font-bold tracking-tight">Nypun HRMS</h1>
          <p className="mt-1 text-sm text-brand-100">
            HR platform for every industry — office, retail and the factory floor
          </p>
        </div>

        <form onSubmit={submit} className="space-y-4 rounded-2xl bg-white p-6 shadow-xl">
          <div>
            <label htmlFor="login-email" className="mb-1 block text-xs font-medium text-slate-600">Email</label>
            <input
              id="login-email"
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@company.com"
              className="input"
              autoComplete="email"
            />
          </div>
          <div>
            <label htmlFor="login-password" className="mb-1 block text-xs font-medium text-slate-600">Password</label>
            <div className="relative">
              <input
                id="login-password"
                type={showPassword ? "text" : "password"}
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="input pr-10"
                autoComplete="current-password"
              />
              <button
                type="button"
                onClick={() => setShowPassword((v) => !v)}
                className="absolute right-2 top-2 rounded p-1 text-slate-400 hover:text-slate-600"
                aria-label={showPassword ? "Hide password" : "Show password"}
              >
                {showPassword ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
          </div>

          {expired && !error && <p role="status" className="rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-700">Your session ended. Sign in again to continue where you left off.</p>}
          {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-xs text-red-600">{error}</p>}

          <button type="submit" disabled={busy} className="btn-primary w-full">
            <LogIn size={16} /> {busy ? "Signing in..." : "Sign in"}
          </button>

          {/* Demo credentials must never ship in a production build. The
              demo script runs `next dev`, so this stays visible there. */}
          {process.env.NODE_ENV !== "production" && (
            <div className="rounded-lg bg-slate-50 p-3 text-xs text-slate-500">
              <p className="mb-1.5 font-medium text-slate-600">Demo accounts (after seeding):</p>
              <div className="flex flex-wrap gap-1.5">
                <button type="button" onClick={() => fillDemo("admin")} className="rounded border bg-white px-2 py-1 hover:border-brand-500">Admin</button>
                <button type="button" onClick={() => fillDemo("hr")} className="rounded border bg-white px-2 py-1 hover:border-brand-500">HR</button>
                <button type="button" onClick={() => fillDemo("worker")} className="rounded border bg-white px-2 py-1 hover:border-brand-500">Worker</button>
              </div>
            </div>
          )}

          <p className="flex items-center justify-center gap-1.5 text-center text-[11px] text-slate-500">
            <Smartphone size={12} /> Installable PWA — works offline, add to home screen
          </p>
        </form>
      </div>
    </div>
  );
}
