"use client";
import { useEffect, useState } from "react";

export default function ChangePasswordPage() {
  const [me, setMe] = useState<any>(null);
  const [f, setF] = useState({ currentPassword: "", newPassword: "", confirmPassword: "" });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then(setMe);
  }, []);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    if (f.newPassword !== f.confirmPassword) return setMsg({ ok: false, text: "The new password and its confirmation do not match." });
    setSaving(true);
    const r = await fetch("/api/auth/change-password", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(f) });
    const j = await r.json().catch(() => ({}));
    setSaving(false);
    if (!r.ok) return setMsg({ ok: false, text: j.error ?? "Could not change the password." });
    setMsg({ ok: true, text: "Password changed. Your other sessions have been signed out." });
    setF({ currentPassword: "", newPassword: "", confirmPassword: "" });
    // Reload so the menu reflects that the password change is done.
    setTimeout(() => window.location.assign(me?.role === "SUPER_ADMIN" ? "/platform" : "/"), 900);
  }

  const field = (k: keyof typeof f, label: string, hint?: string) => (
    <label>
      {label}
      <input type="password" name={k} autoComplete={k === "currentPassword" ? "current-password" : "new-password"} required value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} />
      {hint && <small className="muted">{hint}</small>}
    </label>
  );

  return (
    <section>
      <h1>Change Password</h1>
      <div className="panel" style={{ maxWidth: 520 }}>
        {me?.mustChangePassword && (
          <p className="notice warn">You must choose your own new password before you can continue. (Your account was just created or your password was reset.)</p>
        )}
        <form className="form" onSubmit={submit}>
          {field("currentPassword", "Current password (or the temporary password you were given)")}
          {field("newPassword", "New password", "At least 8 characters, different from the current one.")}
          {field("confirmPassword", "Repeat new password")}
          <button type="submit" disabled={saving}>{saving ? "Saving…" : "Change password"}</button>
        </form>
        {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}
      </div>
    </section>
  );
}
