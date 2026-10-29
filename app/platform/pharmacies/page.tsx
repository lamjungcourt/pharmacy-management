"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { usePlatformApi } from "@/components/usePlatformApi";
import { nepalDateTime } from "@/lib/nepal-time";

const EMPTY = { name: "", address: "", phone: "", email: "", panVat: "", regNo: "", adminName: "", adminUsername: "", adminPassword: "" };

export default function PharmaciesPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [f, setF] = useState({ ...EMPTY });
  const [saving, setSaving] = useState(false);
  const { msg, setMsg, send } = usePlatformApi();
  const load = () => fetch("/api/platform/pharmacies").then((r) => (r.ok ? r.json() : [])).then(setRows);
  useEffect(() => { load(); }, []);

  async function create(e: React.FormEvent) {
    e.preventDefault();
    setMsg(null);
    setSaving(true);
    const j = await send("/api/platform/pharmacies", "POST", {
      name: f.name, address: f.address, phone: f.phone, email: f.email, panVat: f.panVat, regNo: f.regNo,
      admin: { name: f.adminName, username: f.adminUsername, password: f.adminPassword || undefined },
    });
    setSaving(false);
    if (!j) return;
    setMsg({
      ok: true,
      text: `Pharmacy ${j.pharmacy.code} "${j.pharmacy.name}" created with admin ${j.admin.username}.` +
        (j.temporaryPassword ? ` Temporary password: ${j.temporaryPassword}` : "") + " The admin must choose their own password at first sign-in. A 14-day free trial has started.",
    });
    setF({ ...EMPTY });
    load();
  }

  const field = (k: keyof typeof EMPTY, label: string, req = false, type = "text") => (
    <label key={k}>{label}{req && " *"}<input name={k} type={type} required={req} value={f[k]} onChange={(e) => setF({ ...f, [k]: e.target.value })} /></label>
  );

  return (
    <section>
      <h1>Pharmacies</h1>
      <div className="panel">
        <h2>Create pharmacy</h2>
        <form className="medForm" onSubmit={create}>
          <h3>Pharmacy details</h3>
          <div className="medGrid">
            {field("name", "Pharmacy name", true)}{field("address", "Address")}{field("phone", "Phone")}{field("email", "Email")}{field("panVat", "PAN / VAT")}{field("regNo", "Registration no.")}
          </div>
          <h3>First Pharmacy Admin (protected main admin)</h3>
          <div className="medGrid">
            {field("adminName", "Admin full name", true)}{field("adminUsername", "Admin username", true)}
            <label>Temporary password<input name="adminPassword" type="password" placeholder="Blank = generate one" value={f.adminPassword} onChange={(e) => setF({ ...f, adminPassword: e.target.value })} /></label>
          </div>
          <div className="formActions"><button disabled={saving}>{saving ? "Creating…" : "Create pharmacy"}</button></div>
        </form>
        {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}
      </div>
      <div className="panel">
        <table>
          <thead><tr><th>Code</th><th>Pharmacy name</th><th>Address</th><th>Phone</th><th>Status</th><th>Subscription</th><th>Ends</th><th>Days left</th><th>Users</th><th>Created</th><th></th></tr></thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>{p.code}</td><td>{p.name}</td><td>{p.address ?? "—"}</td><td>{p.phone ?? "—"}</td>
                <td><span className={`statusPill ${p.status}`}>{p.status === "ACTIVE" ? "Active" : "Suspended"}</span></td>
                <td><span className={`statusPill ${p.subscription?.status}`}>{p.subscription?.status ?? "—"}</span></td>
                <td>{p.subscription?.endsAt ? nepalDateTime(p.subscription.endsAt) : p.subscription?.trialEndsAt ? `ended ${nepalDateTime(p.subscription.trialEndsAt)}` : "—"}</td>
                <td>{p.subscription && (p.subscription.status === "TRIAL" || p.subscription.status === "ACTIVE") ? p.subscription.daysLeft : "—"}</td>
                <td>{p.userCount}</td><td>{new Date(p.createdAt).toLocaleDateString()}</td>
                <td><Link href={`/platform/pharmacies/${p.id}`}>Manage</Link></td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={11}>No pharmacies yet.</td></tr>}
          </tbody>
        </table>
      </div>
    </section>
  );
}
