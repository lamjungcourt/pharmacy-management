"use client";
import { useEffect, useState } from "react";

type SaleItem = { id: number; quantity: number; returnedQty?: number; sellingRate: number; medicine: { name: string }; batch: { batchNumber: string } };
type Sale = { id: number; invoiceNo: string; cancelled?: boolean; customer?: { name: string } | null; subtotal: number; total: number; items: SaleItem[] };
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
type ReturnRow = {
  id: number; returnDate: string; totalAmount: number; reason?: string | null;
  returnNo?: string | null; settled?: boolean; creditAmount?: number; refundAmount?: number; refundMethod?: string | null;
  sale: { invoiceNo: string };
  items: { quantity: number; amount: number; saleItem: { medicine: { name: string } } }[];
};

export default function ReturnsPage() {
  const [invoiceNo, setInvoiceNo] = useState("");
  const [sale, setSale] = useState<Sale | null>(null);
  const [qtys, setQtys] = useState<Record<number, string>>({});
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState("");
  const [rows, setRows] = useState<ReturnRow[]>([]);
  const [refundMethod, setRefundMethod] = useState("CASH");
  const [saving, setSaving] = useState(false);
  // One key per return being entered: a double click is saved once.
  const [idemKey, setIdemKey] = useState(newKey);

  const load = () => fetch("/api/returns").then((r) => r.json()).then(setRows);
  useEffect(() => {
    load();
  }, []);

  async function lookup() {
    setMsg("");
    setSale(null);
    const r = await fetch(`/api/sales/${encodeURIComponent(invoiceNo)}`);
    const j = await r.json();
    if (!r.ok) {
      setMsg(j.error ?? "Invoice not found");
      return;
    }
    setSale(j.sale);
    setQtys({});
    setIdemKey(newKey());
    if (j.sale.cancelled) setMsg("This sale was voided — nothing can be returned.");
  }

  async function submitReturn() {
    if (!sale) return;
    const items = Object.entries(qtys)
      .filter(([, v]) => Number(v) > 0)
      .map(([saleItemId, quantity]) => ({ saleItemId: Number(saleItemId), quantity: Number(quantity) }));
    if (!items.length) {
      setMsg("Enter a return quantity for at least one item");
      return;
    }
    if (saving) return;
    setSaving(true);
    const r = await fetch("/api/returns", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ invoiceNo: sale.invoiceNo, items, reason, refundMethod, idempotencyKey: idemKey }),
    }).finally(() => setSaving(false));
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      setMsg(j.error ?? "Return failed");
      return;
    }
    setMsg(
      `✅ Return ${j.returnNo ?? ""} saved, stock restored · value Rs. ${Number(j.totalAmount).toFixed(2)}` +
        (j.creditAmount > 0 ? ` · Rs. ${Number(j.creditAmount).toFixed(2)} taken off the customer's balance` : "") +
        (j.refundAmount > 0 ? ` · refund Rs. ${Number(j.refundAmount).toFixed(2)} to the customer (${j.refundMethod})` : "")
    );
    setSale(null);
    setInvoiceNo("");
    setReason("");
    load();
  }

  return (
    <section>
      <h1>Returns</h1>
      <div className="panel">
        <h2>Process a return</h2>
        <div className="grid" style={{ gridTemplateColumns: "3fr 1fr" }}>
          <input placeholder="Invoice number, e.g. INV-00001" value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} />
          <button onClick={lookup}>Find invoice</button>
        </div>
        {msg && <p className="notice">{msg}</p>}
        {sale && (
          <>
            <table>
              <thead>
                <tr><th>Medicine</th><th>Batch</th><th>Sold qty</th><th>Already returned</th><th>Return qty</th></tr>
              </thead>
              <tbody>
                {sale.items.map((it) => (
                  <tr key={it.id}>
                    <td>{it.medicine.name}</td>
                    <td>{it.batch.batchNumber}</td>
                    <td>{it.quantity}</td>
                    <td>{it.returnedQty ?? 0}</td>
                    <td>
                      <input
                        className="qty"
                        type="number"
                        min={0}
                        max={it.quantity - (it.returnedQty ?? 0)}
                        disabled={!!sale.cancelled || it.quantity - (it.returnedQty ?? 0) <= 0}
                        value={qtys[it.id] ?? ""}
                        onChange={(e) => setQtys({ ...qtys, [it.id]: e.target.value })}
                      />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted">
              {sale.customer ? `Customer: ${sale.customer.name} — the return first reduces what this invoice still owes; anything beyond that is refunded.` : "Walk-in sale — the return value is refunded."}{" "}
              Valued at the bill's net rate (bill discount and VAT included).
            </p>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <input placeholder="Reason (optional)" value={reason} onChange={(e) => setReason(e.target.value)} style={{ flex: "1 1 220px" }} />
              <label style={{ display: "inline-flex", gap: 6, alignItems: "center" }}>Refund by
                <select value={refundMethod} onChange={(e) => setRefundMethod(e.target.value)} style={{ width: "auto" }} data-testid="refund-method">
                  <option value="CASH">Cash</option><option value="BANK">Bank</option><option value="WALLET">Wallet</option><option value="CARD">Card</option>
                </select>
              </label>
              <button onClick={submitReturn} disabled={saving || !!sale.cancelled}>{saving ? "Saving…" : "Process Return"}</button>
            </div>
          </>
        )}
      </div>
      <div className="panel">
        <h2>Recent returns</h2>
        <table>
          <thead>
            <tr><th>Date</th><th>Return</th><th>Invoice</th><th>Items</th><th>Value</th><th>Off balance</th><th>Refunded</th><th>Reason</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{new Date(r.returnDate).toLocaleString()}</td>
                <td>{r.returnNo ?? `#${r.id}`}</td>
                <td>{r.sale.invoiceNo}</td>
                <td>{r.items.map((it) => `${it.saleItem.medicine.name} ×${it.quantity}`).join(", ")}</td>
                <td>Rs. {r.totalAmount.toFixed(2)}</td>
                <td>{r.settled ? `Rs. ${(r.creditAmount ?? 0).toFixed(2)}` : <span className="muted">older return</span>}</td>
                <td>{r.settled ? (r.refundAmount ? `Rs. ${r.refundAmount.toFixed(2)} (${r.refundMethod})` : "—") : <span className="muted">not recorded</span>}</td>
                <td>{r.reason ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
