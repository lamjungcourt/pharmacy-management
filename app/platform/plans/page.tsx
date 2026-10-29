"use client";
import { useEffect, useState } from "react";
import { usePlatformApi } from "@/components/usePlatformApi";

const EMPTY = { code: "", name: "", description: "", months: "1", price: "", sortOrder: "50" };

// Subscription plans (Super Admin). Plans are never deleted: deactivate instead.
// A paid period keeps its own copy of the plan name, months and price, so editing a
// plan never changes history. (Payments / activation arrive in a later milestone.)
export default function PlansPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [f, setF] = useState({ ...EMPTY });
  const [editing, setEditing] = useState<any>(null);
  const { msg, setMsg, send } = usePlatformApi();
  const load = () => fetch("/api/platform/plans").then((r) => (r.ok ? r.json() : [])).then(setRows);
  useEffect(() => { load(); }, []);

  const priceOf = (v: string) => (v.trim() === "" ? null : Number(v));
  async function create(e: React.FormEvent) {
    e.preventDefault();
    const j = await send("/api/platform/plans", "POST", { code: f.code, name: f.name, description: f.description || null, months: Number(f.months), price: priceOf(f.price), sortOrder: Number(f.sortOrder) });
    if (j) { setMsg({ ok: true, text: `Plan ${j.name} created.` }); setF({ ...EMPTY }); }
    load();
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    const j = await send(`/api/platform/plans/${editing.id}`, "PUT", {
      name: editing.name, description: editing.description || null, months: Number(editing.months), price: priceOf(String(editing.price ?? "")), sortOrder: Number(editing.sortOrder),
    });
    if (j) { setMsg({ ok: true, text: `Plan ${j.name} saved.` }); setEditing(null); }
    load();
  }
  async function toggle(p: any) {
    const j = await send(`/api/platform/plans/${p.id}`, "PUT", { isActive: !p.isActive });
    if (j) setMsg({ ok: true, text: `Plan ${j.name} ${j.isActive ? "activated" : "deactivated"}.` });
    load();
  }

  return (
    <section>
      <h1>Subscription Plans</h1>
      <p className="muted">Prices are in NPR. A plan without a price is shown to pharmacies as "not set yet". Plans are never deleted; deactivate a plan to hide it.</p>
      {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}
      <div className="panel">
        <table>
          <thead><tr><th>Code</th><th>Name</th><th>Months</th><th>Price (NPR)</th><th>Description</th><th>Order</th><th>Status</th><th></th></tr></thead>
          <tbody>
            {rows.map((p) => (
              <tr key={p.id}>
                <td>{p.code}</td><td>{p.name}</td><td>{p.months}</td><td>{p.price ?? "Not set"}</td><td>{p.description ?? ""}</td><td>{p.sortOrder}</td>
                <td>{p.isActive ? <span className="badge ok">Active</span> : <span className="badge warn">Inactive</span>}</td>
                <td className="rowActions">
                  <button className="ghost" onClick={() => setEditing({ ...p, price: p.price ?? "" })}>Edit</button>
                  <button className="ghost" onClick={() => toggle(p)}>{p.isActive ? "Deactivate" : "Activate"}</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {editing && (
        <div className="panel">
          <h2>Edit {editing.code}</h2>
          <form className="medGrid" onSubmit={save}>
            <label>Name *<input name="editName" required value={editing.name} onChange={(e) => setEditing({ ...editing, name: e.target.value })} /></label>
            <label>Months (1–36) *<input name="editMonths" type="number" min={1} max={36} required value={editing.months} onChange={(e) => setEditing({ ...editing, months: e.target.value })} /></label>
            <label>Price (NPR, blank = not set)<input name="editPrice" type="number" min={0} step="0.01" value={editing.price} onChange={(e) => setEditing({ ...editing, price: e.target.value })} /></label>
            <label>Description<input name="editDescription" value={editing.description ?? ""} onChange={(e) => setEditing({ ...editing, description: e.target.value })} /></label>
            <label>Order<input name="editOrder" type="number" min={0} value={editing.sortOrder} onChange={(e) => setEditing({ ...editing, sortOrder: e.target.value })} /></label>
            <div className="formActions"><button>Save plan</button><button type="button" className="ghost" onClick={() => setEditing(null)}>Cancel</button></div>
          </form>
        </div>
      )}
      <div className="panel">
        <h2>Add plan</h2>
        <form className="medGrid" onSubmit={create}>
          <label>Code *<input name="code" required placeholder="e.g. TWO_YEARS" value={f.code} onChange={(e) => setF({ ...f, code: e.target.value })} /></label>
          <label>Name *<input name="name" required value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></label>
          <label>Months (1–36) *<input name="months" type="number" min={1} max={36} required value={f.months} onChange={(e) => setF({ ...f, months: e.target.value })} /></label>
          <label>Price (NPR, blank = not set)<input name="price" type="number" min={0} step="0.01" value={f.price} onChange={(e) => setF({ ...f, price: e.target.value })} /></label>
          <label>Description<input name="description" value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></label>
          <label>Order<input name="sortOrder" type="number" min={0} value={f.sortOrder} onChange={(e) => setF({ ...f, sortOrder: e.target.value })} /></label>
          <div className="formActions"><button>Add plan</button></div>
        </form>
      </div>
    </section>
  );
}
