"use client";
import { useEffect, useMemo, useState } from "react";

type SupplierInfo = {
  supplier: { id: number; name: string; isActive: boolean };
  summary: { payable: number; advance: number; balance: number };
  openPurchases: { id: number; invoiceNo?: string | null; outstanding: number }[];
};
export type PaymentResult = {
  payment: { id: number; paymentNo: string | null; amount: number; method: string | null };
  appliedToDues: number;
  advanceFromThisPayment: number;
  balance: number;
  payable: number;
  advance: number;
};

const rs = (n: number) => `Rs. ${n.toFixed(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;
const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export const PAYMENT_METHODS: { value: string; label: string; refLabel: string | null }[] = [
  { value: "CASH", label: "Cash", refLabel: null }, // the SPR- receipt number is the proof for cash
  { value: "BANK", label: "Bank transfer", refLabel: "Bank reference" },
  { value: "CHEQUE", label: "Cheque", refLabel: "Cheque number" },
  { value: "WALLET", label: "Wallet (eSewa, Khalti…)", refLabel: "Transaction reference" },
  { value: "CARD", label: "Card", refLabel: "Transaction reference" },
];

export const EXCESS_MESSAGE =
  "This payment exceeds the current outstanding amount. The excess will be recorded as Supplier Advance and automatically used for future purchases.";

/**
 * Record a payment to a supplier. Payments are always applied automatically to the
 * supplier's oldest dues first (FIFO) — no purchase can be chosen. Anything above
 * what is currently owed is kept as supplier advance and applied automatically to
 * the supplier's future purchases (approved: advances are allowed).
 */
export default function SupplierPaymentModal({
  supplierId,
  fromPurchase,
  onClose,
  onSaved,
}: {
  supplierId: number;
  /** Opened from a purchase page: only used to explain the FIFO order to the user. */
  fromPurchase?: { id: number; ref: string };
  onClose: () => void;
  onSaved: (r: PaymentResult) => void;
}) {
  const [info, setInfo] = useState<SupplierInfo | null>(null);
  const [loadError, setLoadError] = useState("");
  const [amount, setAmount] = useState("");
  const [paidDate, setPaidDate] = useState(today());
  const [method, setMethod] = useState("CASH");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  // One key per opened form: a double click or a retried request records the payment once.
  const [idempotencyKey] = useState(newKey);

  useEffect(() => {
    fetch(`/api/suppliers/${supplierId}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load supplier");
        setInfo(j);
      })
      .catch((e) => setLoadError(e.message));
  }, [supplierId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !saving && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const methodInfo = PAYMENT_METHODS.find((m) => m.value === method)!;
  const currentDue = info?.summary.payable ?? 0;
  const currentAdvance = info?.summary.advance ?? 0;
  // openPurchases arrive oldest first (the FIFO order); the ones before this purchase are paid first.
  const fromIndex = fromPurchase && info ? info.openPurchases.findIndex((p) => p.id === fromPurchase.id) : -1;
  const olderOpen = fromIndex > 0 && info ? info.openPurchases.slice(0, fromIndex) : [];
  const amt = Number(amount);
  const amountValid = amount.trim() !== "" && /^\d+(\.\d{1,2})?$/.test(amount.trim()) && amt > 0;
  const resulting = useMemo(() => {
    const net = round2(currentDue - currentAdvance - (amountValid ? amt : 0));
    return { due: Math.max(net, 0), advance: Math.max(-net, 0) };
  }, [amt, amountValid, currentAdvance, currentDue]);
  const exceeds = amountValid && amt > currentDue + 0.004;

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError("");
    if (!amountValid) {
      setError("Enter an amount greater than zero, with at most 2 decimals.");
      return;
    }
    setSaving(true);
    try {
      const r = await fetch(`/api/suppliers/${supplierId}/payments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          amount: amount.trim(),
          paidDate,
          method,
          reference: methodInfo.refLabel && reference ? reference : undefined,
          notes: notes || undefined,
          idempotencyKey,
        }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? "Payment failed");
      onSaved(j);
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  return (
    <div className="modalBackdrop" role="dialog" aria-modal="true" aria-labelledby="payTitle" onClick={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal">
        <h2 id="payTitle">Record supplier payment</h2>
        {loadError && <p className="notice error">{loadError}</p>}
        {!info && !loadError && <p className="muted">Loading…</p>}
        {info && (
          <form className="form" onSubmit={submit}>
            <label>
              Supplier
              <input value={info.supplier.name + (info.supplier.isActive ? "" : " (archived)")} readOnly disabled />
            </label>
            <div className="row2">
              <label>
                Amount (Rs.)
                <input autoFocus inputMode="decimal" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
              </label>
              <label>
                Payment date
                <input type="date" value={paidDate} max={today()} onChange={(e) => setPaidDate(e.target.value)} />
              </label>
            </div>
            {currentDue > 0 && (
              <div style={{ marginTop: -4 }}>
                <button type="button" className="ghost" style={{ padding: "6px 10px", fontSize: 13 }} onClick={() => setAmount(currentDue.toFixed(2))}>
                  Pay full due ({rs(currentDue)})
                </button>
              </div>
            )}
            <div className="row2">
              <label>
                Payment method
                <select value={method} onChange={(e) => setMethod(e.target.value)}>
                  {PAYMENT_METHODS.map((m) => (
                    <option key={m.value} value={m.value}>{m.label}</option>
                  ))}
                </select>
              </label>
              {methodInfo.refLabel ? (
                <label>
                  {methodInfo.refLabel}
                  <input value={reference} onChange={(e) => setReference(e.target.value)} maxLength={100} />
                </label>
              ) : (
                <label>
                  Reference
                  <input value="Receipt number is assigned on save" readOnly disabled />
                </label>
              )}
            </div>
            <label>
              Notes
              <input placeholder="Optional" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={500} />
            </label>
            <p className="muted" style={{ margin: 0 }}>
              Applied automatically to this supplier&apos;s oldest dues first (FIFO).
              {fromPurchase && olderOpen.length > 0 && (
                <> {olderOpen.length} older unpaid purchase{olderOpen.length > 1 ? "s are" : " is"} settled before {fromPurchase.ref}.</>
              )}
            </p>
            <div className={`preview${exceeds ? " warn" : ""}`}>
              <div className="summaryGrid">
                <span>Current due</span><span>{rs(currentDue)}</span>
                <span>Current advance</span><span>{rs(currentAdvance)}</span>
                <span>Payment amount</span><span>{rs(amountValid ? amt : 0)}</span>
                <span>Resulting due</span><span className={resulting.due > 0 ? "money-due" : ""}>{rs(resulting.due)}</span>
                <span>Resulting advance</span><span className={resulting.advance > 0 ? "money-advance" : ""}>{rs(resulting.advance)}</span>
              </div>
              {exceeds && <p style={{ margin: "8px 0 0" }}><b>{EXCESS_MESSAGE}</b></p>}
            </div>
            {error && <p className="notice error" style={{ margin: 0 }}>{error}</p>}
            <div className="formActions" style={{ justifyContent: "flex-end", marginTop: 4 }}>
              <button type="button" className="ghost" onClick={onClose} disabled={saving}>Cancel</button>
              <button type="submit" disabled={saving || !amountValid}>{saving ? "Saving…" : "Save payment"}</button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
