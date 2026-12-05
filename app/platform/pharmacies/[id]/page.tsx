"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { usePlatformApi } from "@/components/usePlatformApi";
import { nepalDateTime } from "@/lib/nepal-time";

const ROLE = { PHARMACY_ADMIN: "Pharmacy Admin", CASHIER: "Cashier", SUPER_ADMIN: "Super Admin" } as Record<string, string>;

// Quick choices for "Extend free trial" (the maximum single extension is 365 days).
const EXTEND_PRESETS = [
  { label: "1 month", days: 30 },
  { label: "3 months", days: 90 },
  { label: "6 months", days: 180 },
  { label: "1 year", days: 365 },
];

export default function PharmacyDetail() {
  const { id } = useParams<{ id: string }>();
  const [p, setP] = useState<any>(null);
  const [users, setUsers] = useState<any[]>([]);
  const [edit, setEdit] = useState<any>(null);
  const [na, setNa] = useState({ name: "", username: "", password: "" });
  const [ext, setExt] = useState({ days: "", reason: "" });
  const { msg, setMsg, send } = usePlatformApi();
  const load = async () => {
    const r = await fetch(`/api/platform/pharmacies/${id}`);
    if (r.ok) { const j = await r.json(); setP(j); setEdit({ name: j.name ?? "", address: j.address ?? "", phone: j.phone ?? "", email: j.email ?? "", panVat: j.panVat ?? "", regNo: j.regNo ?? "" }); }
    const u = await fetch(`/api/platform/pharmacies/${id}/users`);
    if (u.ok) setUsers(await u.json());
  };
  useEffect(() => { load(); }, [id]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (await send(`/api/platform/pharmacies/${id}`, "PUT", edit)) setMsg({ ok: true, text: "Pharmacy details saved." });
    load();
  }
  async function setStatus(kind: "suspend" | "reactivate") {
    const reason = prompt(kind === "suspend" ? "Reason for suspending this pharmacy (all its users will be blocked):" : "Reason for reactivating:");
    if (!reason) return;
    if (await send(`/api/platform/pharmacies/${id}/${kind}`, "POST", { reason })) setMsg({ ok: true, text: kind === "suspend" ? "Pharmacy suspended." : "Pharmacy reactivated." });
    load();
  }
  async function extend(e: React.FormEvent) {
    e.preventDefault();
    const j = await send(`/api/platform/pharmacies/${id}/extend-trial`, "POST", { days: Number(ext.days), reason: ext.reason });
    if (j) {
      setMsg({ ok: true, text: `Trial extended by ${ext.days} day(s). New trial end: ${nepalDateTime(j.subscription.trialEndsAt)}.` });
      setExt({ days: "", reason: "" });
    }
    load();
  }
  async function addAdmin(e: React.FormEvent) {
    e.preventDefault();
    const j = await send(`/api/platform/pharmacies/${id}/users`, "POST", { ...na, password: na.password || undefined });
    if (j) setMsg({ ok: true, text: `Pharmacy Admin ${j.username} created.${j.temporaryPassword ? ` Temporary password: ${j.temporaryPassword}` : ""} They must choose their own password at first sign-in.` });
    setNa({ name: "", username: "", password: "" });
    load();
  }
  async function reset(u: any) {
    if (!confirm(`Reset the password of ${u.username}? They will be signed out and must choose a new password.`)) return;
    const j = await send(`/api/platform/users/${u.id}/reset-password`, "POST", {});
    if (j) setMsg({ ok: true, text: `Temporary password for ${u.username}: ${j.temporaryPassword}` });
    load();
  }
  async function force(u: any) {
    if (await send(`/api/platform/users/${u.id}/force-password-change`, "POST")) setMsg({ ok: true, text: `${u.username} must choose a new password at next sign-in.` });
    load();
  }
  async function toggle(u: any) {
    const reason = u.isActive ? prompt(`Reason for deactivating ${u.username}:`) : "Reactivated by Super Admin";
    if (!reason) return;
    if (await send(`/api/platform/users/${u.id}/status`, "POST", { isActive: !u.isActive, reason })) setMsg({ ok: true, text: `${u.username} ${u.isActive ? "deactivated" : "activated"}.` });
    load();
  }

  if (!p) return <section><p>Loading…</p></section>;
  return (
    <section>
      <p><Link href="/platform/pharmacies">← Pharmacies</Link></p>
      <h1>{p.code} — {p.name} <span className={`statusPill ${p.status}`}>{p.status === "ACTIVE" ? "Active" : "Suspended"}</span></h1>
      {p.status === "SUSPENDED" && <p className="notice error">Suspended {p.suspendedAt ? new Date(p.suspendedAt).toLocaleString() : ""}: {p.suspendReason}</p>}
      {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}
      <div className="panel">
        <h2>Pharmacy details</h2>
        <form className="medForm" onSubmit={save}>
          <div className="medGrid">
            {[["name", "Pharmacy name *"], ["address", "Address"], ["phone", "Phone"], ["email", "Email"], ["panVat", "PAN / VAT"], ["regNo", "Registration no."]].map(([k, label]) => (
              <label key={k}>{label}<input name={k} required={k === "name"} value={edit[k]} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></label>
            ))}
          </div>
          <div className="formActions">
            <button>Save details</button>
            {p.status === "ACTIVE"
              ? <button type="button" className="ghost danger" onClick={() => setStatus("suspend")}>Suspend pharmacy</button>
              : <button type="button" className="ghost" onClick={() => setStatus("reactivate")}>Reactivate pharmacy</button>}
          </div>
        </form>
      </div>
      {p.subscription && (
        <div className="panel">
          <h2>Subscription</h2>
          <div className="subGrid">
            <div><small>Status</small><b><span className={`statusPill ${p.subscription.status}`} data-testid="sub-status">{p.subscription.status}</span></b></div>
            {(p.subscription.status === "TRIAL" || p.subscription.status === "ACTIVE") && <div><small>Days left</small><b>{p.subscription.daysLeft}</b></div>}
            <div><small>Trial started</small><b>{nepalDateTime(p.subscription.trialStartsAt)}</b></div>
            <div><small>Original trial end</small><b>{nepalDateTime(p.subscription.originalTrialEndsAt)}</b></div>
            <div><small>Current trial end</small><b data-testid="trial-end">{nepalDateTime(p.subscription.trialEndsAt)}</b></div>
            <div><small>Paid until</small><b>{p.subscription.paidUntil ? nepalDateTime(p.subscription.paidUntil) : "—"}</b></div>
          </div>
          <h3>Extend free trial</h3>
          {p.subscription.underlying === "ACTIVE" ? (
            <p className="muted">A paid period is running, so the trial cannot be extended.</p>
          ) : (
            <form className="medGrid" onSubmit={extend}>
              <div className="filterRow" style={{ gridColumn: "1 / -1" }} aria-label="Quick choice">
                {EXTEND_PRESETS.map((q) => (
                  <button key={q.days} type="button" className={ext.days === String(q.days) ? "chip active" : "chip"} onClick={() => setExt({ ...ext, days: String(q.days) })}>
                    {q.label} ({q.days} days)
                  </button>
                ))}
              </div>
              <label>Days (1–365) *<input name="extendDays" type="number" min={1} max={365} step={1} required value={ext.days} onChange={(e) => setExt({ ...ext, days: e.target.value })} /></label>
              <label>Reason *<input name="extendReason" required minLength={3} value={ext.reason} onChange={(e) => setExt({ ...ext, reason: e.target.value })} /></label>
              <div className="formActions"><button>Extend trial</button></div>
              <p className="muted" style={{ gridColumn: "1 / -1" }}>
                {p.subscription.underlying === "TRIAL" ? "The trial is running: the days are added to its current end." : "The trial has ended: the days are counted from now."} Every extension is recorded permanently.
              </p>
            </form>
          )}
          <h3>History</h3>
          <table className="auditTable">
            <thead><tr><th>When</th><th>Event</th><th>Details</th><th>By</th></tr></thead>
            <tbody>
              {p.subscriptionHistory.events.map((e: any) => (
                <tr key={e.id}>
                  <td>{nepalDateTime(e.createdAt)}</td>
                  <td>{e.type}</td>
                  <td>
                    {e.days != null && <>{e.days} day(s) </>}
                    {e.previousTrialEndsAt && <>{nepalDateTime(e.previousTrialEndsAt)} → </>}
                    {e.newTrialEndsAt && <>{nepalDateTime(e.newTrialEndsAt)} </>}
                    {e.basis && <>({e.basis}) </>}
                    {e.reason && <>· {e.reason}</>}
                  </td>
                  <td>{e.actorUsername ?? e.source}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <div className="panel">
        <h2>User accounts</h2>
        <p className="muted">Account details only. A Super Admin cannot open this pharmacy's business data.</p>
        <table>
          <thead><tr><th>Name</th><th>Username</th><th>Role</th><th>Status</th><th>Last sign-in</th><th>Actions</th></tr></thead>
          <tbody>
            {users.map((u) => (
              <tr key={u.id}>
                <td>{u.name}</td><td>{u.username}</td><td>{u.isProtected ? "🔒 Pharmacy Admin (main)" : ROLE[u.role]}</td>
                <td>{u.isActive ? <span className="badge ok">Active</span> : <span className="badge warn">Deactivated</span>} {u.mustChangePassword && <span className="badge warn">Must change password</span>}</td>
                <td>{u.lastLoginAt ? new Date(u.lastLoginAt).toLocaleString() : "—"}</td>
                <td className="rowActions">
                  <button className="ghost" onClick={() => reset(u)}>Reset password</button>
                  <button className="ghost" onClick={() => force(u)}>Force password change</button>
                  <button className="ghost" onClick={() => toggle(u)}>{u.isActive ? "Deactivate" : "Activate"}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <h3>Add Pharmacy Admin</h3>
        <form className="medGrid" onSubmit={addAdmin}>
          <label>Full name *<input name="adminName" required value={na.name} onChange={(e) => setNa({ ...na, name: e.target.value })} /></label>
          <label>Username *<input name="adminUsername" required value={na.username} onChange={(e) => setNa({ ...na, username: e.target.value })} /></label>
          <label>Temporary password<input name="adminPassword" type="password" placeholder="Blank = generate one" value={na.password} onChange={(e) => setNa({ ...na, password: e.target.value })} /></label>
          <div className="formActions"><button>Add Pharmacy Admin</button></div>
        </form>
      </div>
    </section>
  );
}
