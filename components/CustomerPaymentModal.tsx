"use client";
import { useEffect, useState } from "react";

// Payment received from a customer. The server refuses more than is owed, allocates the
// money to the oldest dues first and returns the receipt number (CPR-xxxxx).
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export type CustomerPaymentResult = { paymentNo: string; amount: number; allocations: { amount: number; sale?: { invoiceNo: string } | null }[] };

export default function CustomerPaymentModal({
  customer,
  onClose,
  onSaved,
}: {
  customer: { id: number; name: string; dueAmount: number };
  onClose: () => void;
  onSaved: (p: CustomerPaymentResult) => void;
}) {
  const owed = Math.max(0, customer.dueAmount);
  const [amount, setAmount] = useState(owed ? owed.toFixed(2) : "");
  const [method, setMethod] = useState("CASH");
  const [reference, setReference] = useState("");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [key] = useState(newKey);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !saving && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError("");
    const n = Number(amount);
    if (!amount || !Number.isFinite(n) || n <= 0) return setError("Enter the amount received.");
    if (n > owed + 1e-9) return setError(`The customer owes Rs. ${owed.toFixed(2)} — the payment cannot be more than that.`);
    if (method !== "CASH" && !reference.trim()) return setError("Enter the bank / card / wallet reference.");
    setSaving(true);
    try {
      const r = await fetch(`/api/customers/${customer.id}/pay`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: amount.trim(), method, reference: reference || undefined, note: note || undefined, idempotencyKey: key }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) return setError(j.error ?? "Payment failed");
      onSaved(j.payment);
    } catch {
      setError("Could not reach the server. Check the connection and try again — the payment will not be recorded twice.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="modalBackdrop" role="dialog" aria-modal="true" aria-labelledby="cpayTitle" onClick={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal" data-testid="customer-payment-modal">
        <h2 id="cpayTitle">Payment from {customer.name}</h2>
        <p className="muted" style={{ margin: 0 }}>Owes Rs. {owed.toFixed(2)}. The payment settles the oldest dues first.</p>
        <form className="form" onSubmit={save} noValidate>
          <label>Amount received (Rs.)<input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} autoFocus data-testid="cpay-amount" /></label>
          <div className="row2">
            <label>Method
              <select value={method} onChange={(e) => setMethod(e.target.value)} data-testid="cpay-method">
                <option value="CASH">Cash</option><option value="BANK">Bank transfer</option><option value="WALLET">Wallet (eSewa, Khalti…)</option><option value="CARD">Card</option>
              </select>
            </label>
            <label>Reference{method !== "CASH" && " *"}<input value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} placeholder={method === "CASH" ? "optional" : "transaction / slip no."} data-testid="cpay-reference" /></label>
          </div>
          <label>Note<input value={note} maxLength={500} onChange={(e) => setNote(e.target.value)} placeholder="optional" /></label>
          {error && <p className="notice error" role="alert">{error}</p>}
          <div className="formActions">
            <button type="submit" disabled={saving}>{saving ? "Saving…" : "Save payment"}</button>
            <button type="button" className="ghost" onClick={onClose} disabled={saving}>Cancel</button>
          </div>
        </form>
      </div>
    </div>
  );
}
