"use client";
// RC3: edit a recorded (finalized) purchase — Pharmacy Admin. The server enforces every
// restriction (no returns, no later payments / advance applied, stock already sold
// cannot be reversed) and audits the before/after figures with the reason.
import { useState } from "react";
import PurchaseAmendModal from "./PurchaseAmendModal";
import { useIsPharmacyAdmin } from "./useIsPharmacyAdmin";

type Item = {
  medicineId: number; quantity: number; freeQuantity: number; purchaseRate: number; sellingRate: number; vat: number; vatRate?: number | null; mrp?: number | null; ccRate?: number | null;
  medicine: { name: string }; batch: { batchNumber: string; expiryDate: string };
};
type Purchase = { id: number; invoiceNo?: string | null; notes?: string | null; creditDueDate?: string | null; items: Item[]; vatAmount: number; totalAmount: number };
type L = { medicineId: number; name: string; batchNumber: string; expiryDate: string; quantity: string; freeQuantity: string; purchaseRate: string; sellingRate: string; mrp: string; vatPercent: string; vat: string };

export default function PurchaseEditModal({ purchase, onClose, onSaved }: { purchase: Purchase; onClose: () => void; onSaved: (msg: string) => void }) {
  const [invoiceNo, setInvoiceNo] = useState(purchase.invoiceNo ?? "");
  const [notes, setNotes] = useState(purchase.notes ?? "");
  const [creditDueDate, setCreditDueDate] = useState(purchase.creditDueDate ? purchase.creditDueDate.slice(0, 10) : "");
  const [editLines, setEditLines] = useState(false);
  const [lines, setLines] = useState<L[]>(
    purchase.items.map((i) => ({
      medicineId: i.medicineId, name: i.medicine.name, batchNumber: i.batch.batchNumber, expiryDate: i.batch.expiryDate.slice(0, 10),
      quantity: String(i.quantity), freeQuantity: String(i.freeQuantity), purchaseRate: String(i.purchaseRate), sellingRate: String(i.sellingRate),
      mrp: i.mrp != null ? String(i.mrp) : "", vatPercent: i.vatRate != null ? String(i.vatRate) : "", vat: String(i.vat),
    }))
  );
  const [reason, setReason] = useState("");
  const [err, setErr] = useState("");
  const [saving, setSaving] = useState(false);
  const [amending, setAmending] = useState(false);
  const isAdmin = useIsPharmacyAdmin();
  const upd = (i: number, p: Partial<L>) => setLines(lines.map((l, k) => (k === i ? { ...l, ...p } : l)));

  async function save() {
    setErr("");
    if (editLines && reason.trim().length < 3) { setErr("Give a reason for changing the lines (at least 3 characters)"); return; }
    setSaving(true);
    const body: Record<string, unknown> = { invoiceNo, notes, creditDueDate: creditDueDate || null, reason: reason || undefined };
    if (editLines) {
      body.items = lines.filter((l) => Number(l.quantity) > 0).map((l) => ({
        medicineId: l.medicineId, batchNumber: l.batchNumber, expiryDate: l.expiryDate, quantity: l.quantity, freeQuantity: l.freeQuantity || 0,
        purchaseRate: l.purchaseRate, sellingRate: l.sellingRate, mrp: l.mrp === "" ? undefined : l.mrp,
        vatPercent: l.vatPercent === "" ? undefined : l.vatPercent, vat: l.vatPercent === "" ? l.vat || 0 : 0,
      }));
    }
    const r = await fetch(`/api/purchases/${purchase.id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    setSaving(false);
    if (!r.ok) { setErr(j.error ?? "Could not save"); return; }
    onSaved(editLines ? `✅ Purchase corrected: new total Rs. ${Number(j.totalAmount).toFixed(2)} (VAT ${Number(j.vatAmount).toFixed(2)}) — stock and vendor balance updated, change audited` : "✅ Purchase details saved (audited)");
  }

  return (
    <div className="modalBackdrop noprint" role="dialog" aria-modal="true" aria-label="Edit purchase" data-testid="purchase-edit-modal" onClick={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal" style={{ maxWidth: 980 }}>
        <h2>Edit purchase</h2>
        <div className="row2">
          <label>Vendor invoice no.<input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} maxLength={100} /></label>
          <label>Credit due date<input type="date" value={creditDueDate} onChange={(e) => setCreditDueDate(e.target.value)} /></label>
        </div>
        <label>Notes<textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} rows={2} /></label>
        {isAdmin && (
          <div className="notice" style={{ marginTop: 10 }} data-testid="amend-promo">
            <b>Missed a medicine on the supplier bill?</b> Add it — and correct or remove lines — without re-entering the invoice. Lines you do not touch keep their record and their stock.
            <div className="formActions"><button type="button" onClick={() => setAmending(true)} disabled={saving} data-testid="open-amend">➕ Add medicines / amend items…</button></div>
            <span className="muted">Save any changes to the notes or dates above first: this opens a separate step.</span>
          </div>
        )}
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400, marginTop: 8 }}>
          <input type="checkbox" style={{ width: "auto" }} checked={editLines} onChange={(e) => setEditLines(e.target.checked)} data-testid="edit-lines" />
          {isAdmin ? "Older method — replaces every line: correct" : "Correct"} the items (quantities, rates, VAT, batch) — only possible while nothing has been returned or paid later against this purchase, and the stock has not been sold
        </label>
        {editLines && (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead><tr><th>Medicine</th><th>Batch</th><th>Expiry</th><th>Qty</th><th>Free</th><th>Buy</th><th>Sell</th><th>MRP</th><th>VAT %</th></tr></thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={i}>
                    <td>{l.name}</td>
                    <td><input value={l.batchNumber} onChange={(e) => upd(i, { batchNumber: e.target.value })} style={{ minWidth: 90 }} /></td>
                    <td><input type="date" value={l.expiryDate} onChange={(e) => upd(i, { expiryDate: e.target.value })} /></td>
                    <td><input className="qty" type="number" min="0" value={l.quantity} onChange={(e) => upd(i, { quantity: e.target.value })} /></td>
                    <td><input className="qty" type="number" min="0" value={l.freeQuantity} onChange={(e) => upd(i, { freeQuantity: e.target.value })} /></td>
                    <td><input className="qty" type="number" min="0" step="0.01" value={l.purchaseRate} onChange={(e) => upd(i, { purchaseRate: e.target.value })} /></td>
                    <td><input className="qty" type="number" min="0" step="0.01" value={l.sellingRate} onChange={(e) => upd(i, { sellingRate: e.target.value })} /></td>
                    <td><input className="qty" type="number" min="0" step="0.01" value={l.mrp} onChange={(e) => upd(i, { mrp: e.target.value })} /></td>
                    <td><input className="qty" type="number" min="0" max="100" step="0.01" placeholder={l.vatPercent === "" && Number(l.vat) > 0 ? `amt ${l.vat}` : "0"} value={l.vatPercent} onChange={(e) => upd(i, { vatPercent: e.target.value })} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="muted" style={{ fontSize: 12 }}>Set a quantity to 0 to remove a line. Stock of the old lines is reversed and the new lines added (both kept in the stock history).</p>
          </div>
        )}
        <label>Reason {editLines ? "(required)" : "(optional)"}<input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} data-testid="purchase-edit-reason" /></label>
        {err && <p className="notice error">{err}</p>}
        <div className="formActions">
          <button type="button" className="ghost" onClick={onClose} disabled={saving}>Cancel</button>
          <button type="button" onClick={save} disabled={saving} data-testid="purchase-edit-save">{saving ? "Saving…" : "Save changes"}</button>
        </div>
      </div>
      {amending && <PurchaseAmendModal stacked purchaseId={purchase.id} onClose={() => setAmending(false)} onDone={(m) => { setAmending(false); onSaved(m); }} />}
    </div>
  );
}
