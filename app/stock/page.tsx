"use client";
import { useEffect, useState } from "react";
import { allows, type Permissions } from "@/lib/permissions";

type Batch = {
  id: number; batchNumber: string; quantity: number; purchaseRate?: number; sellingRate: number; mrp?: number | null; expiryDate: string;
  medicine: { id: number; name: string; sku: string; minStock: number };
};

export default function StockPage() {
  const [rows, setRows] = useState<Batch[]>([]);
  const [q, setQ] = useState("");
  const [filter, setFilter] = useState<"all" | "low" | "expired" | "expiring" | "aboveMrp">("all");
  const [msg, setMsg] = useState("");
  // Stock adjustment is a separate permission (off by default for cashiers). The API
  // enforces it; this only hides the button for users who do not have it.
  const [canAdjust, setCanAdjust] = useState(false);
  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((me: { permissions?: Permissions } | null) => setCanAdjust(!!me && allows(me.permissions ?? {}, "stock", "edit")))
      .catch(() => setCanAdjust(false));
  }, []);

  const load = () =>
    fetch("/api/medicines?q=" + encodeURIComponent(q))
      .then((r) => r.json())
      .then((meds) => {
        const batches: Batch[] = meds.flatMap((m: any) =>
          m.batches.map((b: any) => ({ ...b, medicine: { id: m.id, name: m.name, sku: m.sku, minStock: m.minStock } }))
        );
        setRows(batches);
      });

  useEffect(() => {
    load();
  }, [q]);

  const now = new Date();
  const soon = new Date(now.getTime() + 90 * 86400000);
  // Flag only: a selling price above MRP is shown, not blocked (rule to be confirmed).
  const aboveMrp = (b: Batch) => b.mrp != null && Math.round(b.sellingRate * 100) > Math.round(b.mrp * 100);
  const visible = rows.filter((b) => {
    if (filter === "low") return b.quantity <= b.medicine.minStock;
    if (filter === "expired") return new Date(b.expiryDate) < now;
    if (filter === "expiring") return new Date(b.expiryDate) >= now && new Date(b.expiryDate) <= soon;
    if (filter === "aboveMrp") return aboveMrp(b);
    return true;
  });

  async function adjust(batch: Batch) {
    const input = prompt(`Adjust stock for ${batch.medicine.name} (${batch.batchNumber}).\nCurrent qty: ${batch.quantity}\nEnter change (e.g. -5 or 10):`);
    if (!input) return;
    const delta = Number(input);
    if (!Number.isInteger(delta) || delta === 0) {
      setMsg("Enter a whole, non-zero number such as -5 or 10.");
      return;
    }
    const reason = (prompt("Reason for adjustment (required, e.g. damaged, counted wrong):") ?? "").trim();
    if (reason.length < 3) {
      setMsg("A reason is required for every stock adjustment.");
      return;
    }
    const r = await fetch("/api/stock/adjust", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ batchId: batch.id, delta, reason }),
    });
    const j = await r.json();
    if (!r.ok) {
      setMsg(j.error ?? "Adjustment failed");
      return;
    }
    setMsg("");
    load();
  }

  return (
    <section>
      <h1>Stock Overview</h1>
      <div className="panel">
        <input placeholder="Search medicine, SKU or batch" value={q} onChange={(e) => setQ(e.target.value)} />
        <div className="filterRow">
          {(["all", "low", "expired", "expiring", "aboveMrp"] as const).map((f) => (
            <button key={f} className={filter === f ? "chip active" : "chip"} onClick={() => setFilter(f)}>
              {f === "all" ? "All" : f === "low" ? "⚠️ Low stock" : f === "expired" ? "🔴 Expired" : f === "expiring" ? "🟠 Expiring soon" : "💲 Price above MRP"}
            </button>
          ))}
        </div>
        {msg && <p className="notice error">{msg}</p>}
        <table>
          <thead>
            <tr><th>Medicine</th><th>SKU</th><th>Batch</th><th>Qty</th><th>Sell</th><th>MRP</th><th>Expiry</th><th>Status</th><th></th>{canAdjust && <th></th>}</tr>
          </thead>
          <tbody>
            {visible.map((b) => {
              const expired = new Date(b.expiryDate) < now;
              const low = b.quantity <= b.medicine.minStock;
              return (
                <tr key={b.id}>
                  <td>{b.medicine.name}</td>
                  <td>{b.medicine.sku}</td>
                  <td>{b.batchNumber}</td>
                  <td>{b.quantity}</td>
                  <td>{b.sellingRate.toFixed(2)}{aboveMrp(b) && <span className="badge warn" style={{ marginLeft: 6 }}>above MRP</span>}</td>
                  <td>{b.mrp != null ? b.mrp.toFixed(2) : "—"}</td>
                  <td>{new Date(b.expiryDate).toLocaleDateString()}</td>
                  <td>{expired ? "🔴 Expired" : low ? "⚠️ Low" : "🟢 Safe"}</td>
                  <td><a className="ghost" href={`/stock/ledger?medicine=${b.medicine.id}`} style={{ padding: "7px 10px", fontSize: 13, borderRadius: 8, textDecoration: "none" }}>📑 Ledger</a></td>
                  {canAdjust && <td><button className="ghost" onClick={() => adjust(b)}>Adjust</button></td>}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
