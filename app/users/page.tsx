"use client";
import { useEffect, useState } from "react";
import { MODULE_KEYS, MODULE_LABELS, PERMISSION_MODULES, DEFAULT_CASHIER_PERMISSIONS, type Action, type ModuleKey, type Permissions } from "@/lib/permissions";

type UserRow = {
  id: number;
  name: string;
  username: string;
  role: "PHARMACY_ADMIN" | "CASHIER";
  isProtected: boolean;
  isActive: boolean;
  mustChangePassword: boolean;
  lastLoginAt: string | null;
  permissions: Permissions;
  customPermissions: boolean;
};

const ROLE_LABEL = { PHARMACY_ADMIN: "Pharmacy Admin", CASHIER: "Cashier" };
const ACTION_LABEL: Record<Action, string> = { view: "View", add: "Add", edit: "Edit", delete: "Delete" };
const ACTIONS: Action[] = ["view", "add", "edit", "delete"];

export default function UsersPage() {
  const [rows, setRows] = useState<UserRow[]>([]);
  const [me, setMe] = useState<{ id: number } | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [f, setF] = useState({ name: "", username: "", password: "", role: "CASHIER" });
  const [editing, setEditing] = useState<{ id: number; perms: Permissions } | null>(null);

  const load = () => fetch("/api/users").then((r) => (r.ok ? r.json() : [])).then(setRows);
  useEffect(() => {
    load();
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then(setMe);
  }, []);

  async function send(url: string, method: string, body?: unknown) {
    const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) setMsg({ ok: false, text: j.error ?? "Something went wrong" });
    return r.ok ? j : null;
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    const j = await send("/api/users", "POST", { ...f, password: f.password || undefined });
    if (!j) return;
    setMsg({
      ok: true,
      text: j.temporaryPassword
        ? `User ${j.username} created. Temporary password: ${j.temporaryPassword} — give it to them; they must choose their own password at first sign-in.`
        : `User ${j.username} created. They must choose their own password at first sign-in.`,
    });
    setF({ name: "", username: "", password: "", role: "CASHIER" });
    load();
  }

  async function changeRole(u: UserRow) {
    const role = u.role === "PHARMACY_ADMIN" ? "CASHIER" : "PHARMACY_ADMIN";
    if (!confirm(`Make ${u.username} a ${ROLE_LABEL[role]}? They will be signed out.`)) return;
    if (await send(`/api/users/${u.id}`, "PUT", { role })) setMsg({ ok: true, text: `${u.username} is now ${ROLE_LABEL[role]}.` });
    load();
  }

  async function resetPassword(u: UserRow) {
    if (!confirm(`Reset the password of ${u.username}? They will be signed out and must choose a new password.`)) return;
    const j = await send(`/api/users/${u.id}/reset-password`, "POST", {});
    if (j) setMsg({ ok: true, text: `Temporary password for ${u.username}: ${j.temporaryPassword} — give it to them; they must change it at next sign-in.` });
    load();
  }

  async function forceChange(u: UserRow) {
    if (!confirm(`Make ${u.username} choose a new password? They will be signed out now.`)) return;
    if (await send(`/api/users/${u.id}/force-password-change`, "POST")) setMsg({ ok: true, text: `${u.username} must choose a new password at next sign-in.` });
    load();
  }

  async function toggleActive(u: UserRow) {
    const reason = u.isActive ? prompt(`Reason for deactivating ${u.username}:`) : "";
    if (u.isActive && !reason) return;
    if (await send(`/api/users/${u.id}`, "PUT", { isActive: !u.isActive, reason })) setMsg({ ok: true, text: `${u.username} ${u.isActive ? "deactivated" : "activated"}.` });
    load();
  }

  async function remove(u: UserRow) {
    if (!confirm(`Delete user ${u.username}? This cannot be undone. (Users with sales history cannot be deleted — deactivate them instead.)`)) return;
    if (await send(`/api/users/${u.id}`, "DELETE")) setMsg({ ok: true, text: `${u.username} deleted.` });
    load();
  }

  async function savePermissions(u: UserRow, perms: Permissions | null) {
    if (await send(`/api/users/${u.id}`, "PUT", { permissions: perms })) {
      setMsg({ ok: true, text: `Permissions of ${u.username} saved. They will be signed out so the change applies immediately.` });
      setEditing(null);
      load();
    }
  }

  const toggle = (m: ModuleKey, a: Action) => {
    if (!editing) return;
    const cur = new Set(editing.perms[m] ?? []);
    if (cur.has(a)) {
      cur.delete(a);
      if (a === "view") cur.clear(); // nothing works without view
    } else {
      cur.add(a);
      if ((PERMISSION_MODULES[m] as readonly string[]).includes("view")) cur.add("view");
    }
    setEditing({ ...editing, perms: { ...editing.perms, [m]: [...cur] } });
  };

  return (
    <section>
      <h1>Users &amp; Permissions</h1>
      <div className="panel">
        <h2>Add user</h2>
        <form className="medGrid" onSubmit={add}>
          <label>Full name *<input name="name" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>Username *<input name="username" required value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} /></label>
          <label>
            Temporary password
            <input name="password" type="password" placeholder="Blank = generate one" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} />
          </label>
          <label>
            Role
            <select name="role" value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
              <option value="CASHIER">Cashier</option>
              <option value="PHARMACY_ADMIN">Pharmacy Admin</option>
            </select>
          </label>
          <div className="formActions"><button>Add user</button></div>
        </form>
        <p className="muted">New users must choose their own password at first sign-in. Cashiers start with the standard cashier permissions; change them with “Permissions”.</p>
        {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}
      </div>

      {editing && (() => {
        const u = rows.find((r) => r.id === editing.id)!;
        return (
          <div className="panel">
            <h2>Permissions of {u.name} ({u.username})</h2>
            <table className="permTable">
              <thead><tr><th>Module</th>{ACTIONS.map((a) => <th key={a}>{ACTION_LABEL[a]}</th>)}</tr></thead>
              <tbody>
                {MODULE_KEYS.map((m) => (
                  <tr key={m}>
                    <td>{MODULE_LABELS[m]}</td>
                    {ACTIONS.map((a) => (
                      <td key={a}>
                        {(PERMISSION_MODULES[m] as readonly string[]).includes(a) ? (
                          <input type="checkbox" aria-label={`${MODULE_LABELS[m]} ${ACTION_LABEL[a]}`} checked={!!editing.perms[m]?.includes(a)} onChange={() => toggle(m, a)} />
                        ) : <span className="muted">—</span>}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted">Always admin-only (cannot be given to a cashier): users, pharmacy profile, audit log, voids, reconciliation, reset.</p>
            <div className="formActions">
              <button type="button" onClick={() => savePermissions(u, editing.perms)}>Save permissions</button>
              <button type="button" className="ghost" onClick={() => setEditing({ ...editing, perms: { ...DEFAULT_CASHIER_PERMISSIONS } })}>Standard cashier set</button>
              <button type="button" className="ghost" onClick={() => setEditing(null)}>Cancel</button>
            </div>
          </div>
        );
      })()}

      <div className="panel">
        <table>
          <thead>
            <tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th>Last sign-in</th><th>Actions</th></tr>
          </thead>
          <tbody>
            {rows.map((u) => {
              const self = me?.id === u.id;
              return (
                <tr key={u.id}>
                  <td>{u.name}</td>
                  <td>{u.username}</td>
                  <td>{u.isProtected ? "🔒 Pharmacy Admin (main)" : ROLE_LABEL[u.role]}{u.role === "CASHIER" && u.customPermissions ? " · custom permissions" : ""}</td>
                  <td>
                    {u.isActive ? <span className="badge ok">Active</span> : <span className="badge warn">Deactivated</span>}{" "}
                    {u.mustChangePassword && <span className="badge warn">Must change password</span>}
                  </td>
                  <td>{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : "—"}</td>
                  <td className="rowActions">
                    {u.role === "CASHIER" && <button className="ghost" onClick={() => setEditing({ id: u.id, perms: u.permissions })}>Permissions</button>}
                    <button className="ghost" disabled={u.isProtected || self} onClick={() => changeRole(u)}>
                      {u.role === "PHARMACY_ADMIN" ? "Make Cashier" : "Make Admin"}
                    </button>
                    <button className="ghost" disabled={self} onClick={() => resetPassword(u)}>Reset password</button>
                    <button className="ghost" disabled={self} onClick={() => forceChange(u)}>Force password change</button>
                    <button className="ghost" disabled={u.isProtected || self} onClick={() => toggleActive(u)}>{u.isActive ? "Deactivate" : "Activate"}</button>
                    <button className="ghost danger" disabled={u.isProtected || self} onClick={() => remove(u)}>Delete</button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
