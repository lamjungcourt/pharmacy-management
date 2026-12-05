"use client";
// RC3: edit a sales invoice (Pharmacy Admin). The server enforces every rule
// (lib/sale-edit.ts); this window only previews the new figures with the same VAT code.
import { useEffect, useState } from "react";
import { computeSaleVat } from "@/lib/vat";

type Line = { medicineId: number; batchId: number; name: string; batch: string; qty: string; rate: number; vatExempt: boolean; isNew: boolean };
type SaleDetail = {
  id: number; invoiceNo: string; total: number; paid: number; discount: number; tax: number; vatRate: number | null; vatMode: "EXCLUSIVE" | "INCLUSIVE" | null;
  customer?: { name: string } | null; cancelled: boolean;
  items: { medicineId: number; batchId: number; quantity: number; sellingRate: number; vatExempt: boolean | null; medicine: { name: string }; batch: { batchNumber: string } }[];
};
type Med = { id: number; name: string; vatExempt?: boolean | null; batches: { id: number; batchNumber: string; quantity: number; sellingRate: number; mrp?: number | null }[] };

const P = (n: number) => Math.round(Number((n * 100).toPrecision(15)));

export default function SaleEditModal({ saleId, onClose, onSaved }: { saleId: number; onClose: () => void; onSaved: (msg: string) => void }) {
  const [sale, setSale] = useState<SaleDetail | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [discount, setDiscount] = useState("0");
  const [paid, setPaid] = useState("");
  const [reason, setReason] = useState("");
  const [q, setQ] = useState("");
  const [meds, setMeds] = useState<Med[]>([]);
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    fetch(`/api/sales/${saleId}`).then(async (r) => {
      const j = await r.json();
      if (!r.ok) { setErr(j.error ?? "Could not load the bill"); return; }
      const s: SaleDetail = j.sale;
      setSale(s);
      setDiscount(String(s.discount));
      setLines(s.items.map((i) => ({ medicineId: i.medicineId, batchId: i.batchId, name: i.medicine.name, batch: i.batch.batchNumber, qty: String(i.quantity), rate: i.sellingRate, vatExempt: !!i.vatExempt, isNew: false })));
    });
  }, [saleId]);
  useEffect(() => {
    if (!q.trim()) { setMeds([]); return; }
    const t = setTimeout(() => fetch("/api/medicines?q=" + encodeURIComponent(q)).then((r) => r.json()).then((m) => setMeds(Array.isArray(m) ? m.slice(0, 6) : [])), 250);
    return () => clearTimeout(t);
  }, [q]);

  if (err && !sale) return <div className="modalBackdrop"><div className="modal"><p className="notice error">{err}</p><button onClick={onClose}>Close</button></div></div>;
  if (!sale) return <div className="modalBackdrop"><div className="modal"><p>Loading…</p></div></div>;

  const preRc3 = sale.vatRate == null;
  const kept = lines.filter((l) => Number(l.qty) > 0);
  const subtotalP = kept.reduce((s, l) => s + (Number.isInteger(Number(l.qty)) ? Number(l.qty) : 0) * P(l.rate), 0);
  const discountP = Math.min(subtotalP, Math.max(0, P(Number(discount) || 0)));
  const bill = computeSaleVat(
    kept.map((l) => ({ quantity: Number.isInteger(Number(l.qty)) ? Number(l.qty) : 0, ratePaisa: P(l.rate), vatExempt: l.vatExempt })),
    { discountP, vatRate: sale.vatRate ?? 0, mode: sale.vatMode ?? "EXCLUSIVE", applyVat: (sale.vatRate ?? 0) > 0 }
  );
  const newTotal = bill.totalP / 100;
  const walkIn = !sale.customer;
  const paidShown = paid !== "" ? Number(paid) : Math.min(sale.paid, newTotal);

  function addMed(m: Med) {
    const b = m.batches.find((x) => x.quantity > 0);
    if (!b) return;
    setLines([...lines, { medicineId: m.id, batchId: b.id, name: m.name, batch: b.batchNumber, qty: "1", rate: b.sellingRate, vatExempt: !!m.vatExempt, isNew: true }]);
    setQ("");
    setMeds([]);
  }

  async function save() {
    setErr("");
    if (reason.trim().length < 3) { setErr("Give a reason for the change (at least 3 characters)"); return; }
    if (!kept.length) { setErr("An invoice needs at least one item — void the sale instead"); return; }
    setSaving(true);
    const r = await fetch(`/api/sales/${saleId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ items: kept.map((l) => ({ medicineId: l.medicineId, batchId: l.batchId, quantity: Number(l.qty) })), discount: Number(discount) || 0, paid: paid === "" ? undefined : Number(paid), reason }),
    });
    const j = await r.json().catch(() => ({}));
    setSaving(false);
    if (!r.ok) { setErr(j.error ?? "Could not save the change"); return; }
    onSaved(
      `✅ ${sale!.invoiceNo} revised (revision ${j.revisionNo}): new total Rs. ${Number(j.sale.total).toFixed(2)}` +
        (j.refund > 0 ? ` · refund Rs. ${Number(j.refund).toFixed(2)} to the customer` : "") +
        (j.collected > 0 ? ` · collect Rs. ${Number(j.collected).toFixed(2)} more` : "") +
        (j.customerBalanceChange ? ` · customer balance ${j.customerBalanceChange > 0 ? "+" : ""}${Number(j.customerBalanceChange).toFixed(2)}` : "")
    );
  }

  return (
    <div className="modalBackdrop" role="dialog" aria-modal="true" aria-label={`Edit ${sale.invoiceNo}`} data-testid="sale-edit-modal" onClick={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal" style={{ maxWidth: 760 }}>
        <h2>Edit invoice {sale.invoiceNo}</h2>
        <p className="muted" style={{ marginTop: 0 }}>
          Customer: {sale.customer?.name ?? "Walk-in"} · VAT {sale.vatRate ?? 0}% ({sale.vatMode === "INCLUSIVE" ? "prices include VAT" : "added on top"}) — the bill keeps its own VAT rate. Existing lines keep their original price. The old version is kept in the history.
        </p>
        {preRc3 && <p className="notice error">This bill was recorded before RC3 and cannot be edited. Void it and make a new bill instead.</p>}
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead><tr><th>Medicine</th><th>Batch</th><th>Qty</th><th>Rate</th><th>Amount</th><th></th></tr></thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i} style={Number(l.qty) > 0 ? undefined : { opacity: 0.5 }}>
                  <td>{l.name}{l.vatExempt && <small className="muted"> · VAT exempt</small>}{l.isNew && <small className="muted"> · new</small>}</td>
                  <td>{l.batch}</td>
                  <td><input className="qty" type="number" min="0" value={l.qty} onChange={(e) => setLines(lines.map((x, k) => (k === i ? { ...x, qty: e.target.value } : x)))} aria-label={`Quantity ${l.name}`} /></td>
                  <td>{l.rate.toFixed(2)}</td>
                  <td>{((Number(l.qty) || 0) * l.rate).toFixed(2)}</td>
                  <td><button type="button" className="ghost" style={{ padding: "2px 8px" }} onClick={() => setLines(lines.map((x, k) => (k === i ? { ...x, qty: "0" } : x)))}>Remove</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <input placeholder="Add a medicine…" value={q} onChange={(e) => setQ(e.target.value)} disabled={preRc3} />
        {meds.map((m) => (
          <button key={m.id} type="button" className="suggest" onClick={() => addMed(m)}>{m.name}{!m.batches.some((b) => b.quantity > 0) ? " — no stock" : ""}</button>
        ))}
        <div className="row2" style={{ marginTop: 10 }}>
          <label>Discount (Rs.)<input type="number" min="0" step="0.01" value={discount} onChange={(e) => setDiscount(e.target.value)} /></label>
          <label>
            Amount paid (Rs.)
            <input type="number" min="0" step="0.01" placeholder={paidShown.toFixed(2)} value={paid} onChange={(e) => setPaid(e.target.value)} />
            <small className="muted" style={{ fontWeight: 400 }}>{walkIn ? "Walk-in bills must stay fully paid." : "Leave empty to keep what was paid (up to the new total)."}</small>
          </label>
        </div>
        <table style={{ maxWidth: 360, marginLeft: "auto" }}>
          <tbody>
            <tr><td>Subtotal</td><td style={{ textAlign: "right" }}>{(bill.subtotalP / 100).toFixed(2)}</td></tr>
            <tr><td>Discount</td><td style={{ textAlign: "right" }}>{bill.discountP ? `-${(bill.discountP / 100).toFixed(2)}` : "0.00"}</td></tr>
            <tr><td>Taxable / exempt</td><td style={{ textAlign: "right" }}>{(bill.taxableP / 100).toFixed(2)} / {(bill.exemptP / 100).toFixed(2)}</td></tr>
            <tr><td>VAT</td><td style={{ textAlign: "right" }}>{(bill.vatP / 100).toFixed(2)}</td></tr>
            <tr><td><b>New total</b></td><td style={{ textAlign: "right" }}><b data-testid="edit-new-total">Rs. {newTotal.toFixed(2)}</b></td></tr>
            <tr><td className="muted">Was</td><td className="muted" style={{ textAlign: "right" }}>Rs. {sale.total.toFixed(2)}</td></tr>
          </tbody>
        </table>
        <label>Reason for the change (required)<input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} placeholder="e.g. customer returned one strip before leaving" data-testid="edit-reason" /></label>
        {err && <p className="notice error">{err}</p>}
        <div className="formActions">
          <button type="button" className="ghost" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" onClick={save} disabled={saving || preRc3} data-testid="edit-save">{saving ? "Saving…" : "Save revised invoice"}</button>
        </div>
      </div>
    </div>
  );
}
