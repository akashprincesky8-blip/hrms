"use client";

import { useState } from "react";
import { post } from "@/lib/client";
import { Card, Field } from "@/components/ui";

export default function ChangePasswordPage() {
  const [currentPassword, setCurrentPassword] = useState("");
  const [newPassword, setNewPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (newPassword !== confirm) return setError("New passwords do not match");
    setBusy(true);
    setError(null);
    try {
      await post("/api/auth/password", { currentPassword, newPassword });
      // Full page load: while the password change was pending, the router
      // cached every prefetched page as "redirect to /change-password".
      window.location.replace("/dashboard");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not change password");
      setBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-lg space-y-4">
      <div>
        <h1 className="text-xl font-bold text-slate-800">Change password</h1>
        <p className="text-sm text-slate-500">Set a new password. If you signed in with a temporary password, do this before continuing. Other signed-in devices are signed out.</p>
      </div>
      <Card title="Change your password" subtitle="Use at least 12 characters with upper/lowercase letters and a number.">
        <form className="space-y-4" onSubmit={submit}>
          <Field label="Current password"><input className="input" type="password" autoComplete="current-password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} required /></Field>
          <Field label="New password"><input className="input" type="password" autoComplete="new-password" minLength={12} value={newPassword} onChange={(e) => setNewPassword(e.target.value)} required /></Field>
          <Field label="Confirm new password"><input className="input" type="password" autoComplete="new-password" minLength={12} value={confirm} onChange={(e) => setConfirm(e.target.value)} required /></Field>
          {error && <p className="text-sm text-red-600">{error}</p>}
          <button className="btn-primary" disabled={busy}>{busy ? "Saving…" : "Change password"}</button>
        </form>
      </Card>
    </div>
  );
}
