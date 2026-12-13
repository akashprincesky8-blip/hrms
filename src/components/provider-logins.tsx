"use client";

/**
 * Labour-provider logins (HR).
 *
 * HR decides which providers get a login. The provider signs in with that email
 * and lands in its own portal — its workers, their days, its invoices. No
 * employee salary figures are ever sent to a provider.
 */
import { useCallback, useEffect, useState } from "react";
import { KeyRound, RefreshCw, ShieldOff, UserPlus } from "lucide-react";
import { api, del, patch, post } from "@/lib/client";
import { Badge, Card, Field, Spinner } from "@/components/ui";

type Provider = {
  id: string;
  name: string;
  isActive: boolean;
  user: { id: string; email: string; isActive: boolean; lastLoginAt: string | null } | null;
  _count: { workers: number };
};

export default function ProviderLogins({ canManage }: { canManage: boolean }) {
  const [rows, setRows] = useState<Provider[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [email, setEmail] = useState("");
  const [target, setTarget] = useState<Provider | null>(null);
  const [issued, setIssued] = useState<{ name: string; email: string; password: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const data = await api<{ contractors: Provider[] }>("/api/contractors/account");
      setRows(data.contractors);
      setError("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load provider logins");
    }
  }, []);

  // Reload when the tab regains focus, so a provider just added above shows up.
  useEffect(() => {
    void load();
    const refresh = () => { if (document.visibilityState === "visible") void load(); };
    window.addEventListener("focus", refresh);
    window.addEventListener("hrms:contractors-changed", refresh);
    return () => { window.removeEventListener("focus", refresh); window.removeEventListener("hrms:contractors-changed", refresh); };
  }, [load]);

  async function run(key: string, fn: () => Promise<void>) {
    setBusy(key);
    setError("");
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Action failed");
    }
    setBusy("");
  }

  const create = (provider: Provider) =>
    run(provider.id, async () => {
      const result = await post<{ user: { email: string }; temporaryPassword: string; contractor: { name: string } }>(
        "/api/contractors/account",
        { action: "create", id: provider.id, email },
      );
      setIssued({ name: result.contractor.name, email: result.user.email, password: result.temporaryPassword });
      setTarget(null);
      setEmail("");
    });

  if (error && !rows) return <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>;
  if (!rows) return <Spinner />;

  return (
    <Card
      title="Provider logins"
      subtitle="Give a labour provider a portal login for its own workers. Providers never see employee pay."
      action={
        <button className="btn-secondary" onClick={() => void load()}>
          <RefreshCw size={14} /> Refresh
        </button>
      }
    >
      {error && <p role="alert" className="mb-2 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>}
      {issued && (
        <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900">
          <p className="font-semibold">Login for {issued.name} — shown once</p>
          <p className="mt-1">Email: <b>{issued.email}</b></p>
          <p className="font-mono text-lg">{issued.password}</p>
          <p className="mt-1 text-xs">Share it with the provider over a trusted channel. They must set their own password at first sign-in.</p>
          <button className="btn-secondary mt-2" onClick={() => setIssued(null)}>Done</button>
        </div>
      )}

      {rows.length === 0 ? (
        <p className="text-sm text-slate-500">No labour providers yet. Add one above first.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full whitespace-nowrap text-sm">
            <thead>
              <tr>{["Provider", "Login", "Last sign-in", "Workers", ""].map((h) => <th className="th" key={h}>{h}</th>)}</tr>
            </thead>
            <tbody>
              {rows.map((provider) => {
                const user = provider.user;
                const key = provider.id;
                return (
                  <tr key={provider.id}>
                    <td className="td font-medium">{provider.name}{!provider.isActive && <span className="ml-1 text-xs text-slate-400">· inactive</span>}</td>
                    <td className="td">
                      {user ? (
                        <span className="flex items-center gap-2">
                          {user.email}
                          {user.isActive ? <Badge tone="green">active</Badge> : <Badge tone="red">disabled</Badge>}
                        </span>
                      ) : (
                        <span className="text-slate-400">no login</span>
                      )}
                    </td>
                    <td className="td text-xs text-slate-500">{user?.lastLoginAt ? new Date(user.lastLoginAt).toLocaleString() : "—"}</td>
                    <td className="td">{provider._count.workers}</td>
                    <td className="td">
                      {canManage ? (
                        <div className="flex flex-wrap gap-1.5">
                          {!user ? (
                            <button className="btn-secondary" disabled={!provider.isActive || busy === key} onClick={() => { setTarget(provider); setEmail(""); }}>
                              <UserPlus size={14} /> Create login
                            </button>
                          ) : (
                            <>
                              <button
                                className="btn-secondary"
                                disabled={busy === key}
                                onClick={() =>
                                  void run(key, async () => {
                                    const result = await post<{ user: { id: string; email: string }; temporaryPassword: string }>("/api/contractors/account", { action: "reset", id: provider.id });
                                    setIssued({ name: provider.name, email: result.user.email, password: result.temporaryPassword });
                                  })
                                }
                              >
                                <KeyRound size={14} /> Reset password
                              </button>
                              <button className="btn-secondary" disabled={busy === key} onClick={() => void run(key, async () => { await patch("/api/contractors/account", { id: provider.id, active: !user.isActive }); })}>
                                {user.isActive ? "Disable" : "Enable"}
                              </button>
                              <button
                                className="rounded p-1 text-red-400 hover:bg-red-50"
                                aria-label={`Remove login of ${provider.name}`}
                                disabled={busy === key}
                                onClick={() => {
                                  if (window.confirm(`Remove ${provider.name}'s login? Any open portal closes immediately.`))
                                    void run(key, async () => { await del(`/api/contractors/account?id=${encodeURIComponent(provider.id)}`); });
                                }}
                              >
                                <ShieldOff size={15} />
                              </button>
                            </>
                          )}
                        </div>
                      ) : (
                        <span className="text-xs text-slate-400">Admin only</span>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {target && (
        <form
          className="mt-3 flex flex-wrap items-end gap-2 rounded-lg bg-slate-50 p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void create(target);
          }}
        >
          <Field label={`Login email for ${target.name}`}>
            <input className="input w-72" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} placeholder="owner@provider.example" />
          </Field>
          <button className="btn-primary" disabled={busy === target.id}>Create login</button>
          <button type="button" className="btn-secondary" onClick={() => setTarget(null)}>Cancel</button>
        </form>
      )}
    </Card>
  );
}
