"use client";
import { useEffect, useState } from "react";
import { usePlatformApi } from "@/components/usePlatformApi";

export default function SuperAdminsPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [me, setMe] = useState<any>(null);
  const [f, setF] = useState({ name: "", username: "", password: "" });
  const { msg, setMsg, send } = usePlatformApi();
  const load = () => fetch("/api/platform/super-admins").then((r) => (r.ok ? r.json() : [])).then(setRows);
  useEffect(() => { load(); fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then(setMe); }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    const j = await send("/api/platform/super-admins", "POST", { ...f, password: f.password || undefined });
    if (j) setMsg({ ok: true, text: `Super Admin ${j.username} created.${j.temporaryPassword ? ` Temporary password: ${j.temporaryPassword}` : ""} They must choose their own password at first sign-in.` });
    setF({ name: "", username: "", password: "" });
    load();
  }
  async function reset(u: any) {
    if (!confirm(`Reset the password of ${u.username}?`)) return;
    const j = await send(`/api/platform/users/${u.id}/reset-password`, "POST", {});
    if (j) setMsg({ ok: true, text: `Temporary password for ${u.username}: ${j.temporaryPassword}` });
    load();
  }
  async function toggle(u: any) {
    const reason = u.isActive ? prompt(`Reason for deactivating ${u.username}:`) : "Reactivated";
    if (!reason) return;
    if (await send(`/api/platform/users/${u.id}/status`, "POST", { isActive: !u.isActive, reason })) setMsg({ ok: true, text: `${u.username} ${u.isActive ? "deactivated" : "activated"}.` });
    load();
  }

  return (
    <section>
      <h1>Super Admins</h1>
      <div className="panel">
        <p className="muted">Only a Super Admin can create another Super Admin. Super Admins can never be deleted; you cannot deactivate yourself or the last active Super Admin.</p>
        <form className="medGrid" onSubmit={create}>
          <label>Full name *<input name="name" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>Username *<input name="username" required value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></label>
          <label>Temporary password<input name="password" type="password" placeholder="Blank = generate one" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></label>
          <div className="formActions"><button>Create Super Admin</button></div>
        </form>
        {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}
      </div>
      <div className="panel">
        <table>
          <thead><tr><th>Name</th><th>Username</th><th>Status</th><th>Last sign-in</th><th>Actions</th></tr></thead>
          <tbody>
            {rows.map((u) => (
              <tr key={u.id}>
                <td>{u.name}{me?.id === u.id ? " (you)" : ""}</td><td>{u.username}</td>
                <td>{u.isActive ? <span className="badge ok">Active</span> : <span className="badge warn">Deactivated</span>} {u.mustChangePassword && <span className="badge warn">Must change password</span>}</td>
                <td>{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : "—"}</td>
                <td className="rowActions">
                  <button className="ghost" disabled={me?.id === u.id} onClick={() => reset(u)}>Reset password</button>
                  <button className="ghost" disabled={me?.id === u.id} onClick={() => toggle(u)}>{u.isActive ? "Deactivate" : "Activate"}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
