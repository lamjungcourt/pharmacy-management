"use client";
import { use, useEffect, useState } from "react";
import Link from "next/link";

type Balance = { balance: number; payable: number; advance: number };
type Receipt = {
  payment: {
    id: number; paymentNo: string | null; amount: number; paidDate: string; createdAt: string;
    method: string | null; reference: string | null; notes: string | null; source: string; status: string;
    voidedAt: string | null; voidReason: string | null; voidedBy?: { name: string } | null;
    createdBy?: { name: string } | null;
    supplier: { id: number; name: string; company?: string | null; address?: string | null; phone?: string | null; pan?: string | null; panVat?: string | null };
    allocations: { id: number; amount: number; purchase?: { id: number; invoiceNo?: string | null } | null }[];
  };
  afterPayment: Balance | null;
  releasedAllocations: { id: number; amount: number; releasedAt: string; releaseReason: string | null; purchase?: { id: number; invoiceNo?: string | null } | null }[];
  settings: { name: string; address?: string; phone?: string; panVat?: string; logoUrl?: string } | null;
};

const rs = (n: number) => `Rs. ${n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const methodName: Record<string, string> = { CASH: "CASH", BANK: "BANK TRANSFER", CHEQUE: "CHEQUE", WALLET: "WALLET", CARD: "CARD" };
const refLabel: Record<string, string> = { BANK: "Bank reference", CHEQUE: "Cheque number", WALLET: "Transaction reference", CARD: "Transaction reference" };
const purchaseRef = (p: { id: number; invoiceNo?: string | null }) => p.invoiceNo || `PUR-${String(p.id).padStart(6, "0")}`;

// Printable receipt for one supplier payment. Cash payments print as a
// "CASH PAYMENT RECEIPT"; the permanent SPR- number is the proof of payment.
export default function SupplierPaymentReceipt({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [data, setData] = useState<Receipt | null>(null);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch(`/api/supplier-payments/${id}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load payment");
        setData(j);
      })
      .catch((e) => setError(e.message));
  }, [id]);

  if (error) return <section><p className="notice error">{error}</p></section>;
  if (!data) return <section><p>Loading…</p></section>;

  const { payment: p, afterPayment, settings, releasedAllocations } = data;
  const isCash = p.method === "CASH";
  const voided = p.status === "VOIDED";
  const number = p.paymentNo ?? `#${p.id}`;
  const applied = p.allocations.reduce((s, a) => s + a.amount, 0);

  return (
    <section className="invoiceWrap">
      <div className="noprint invoiceToolbar">
        <Link href={`/suppliers/${p.supplier.id}`} className="ghost" style={{ padding: "9px 14px", borderRadius: 8, textDecoration: "none" }}>← {p.supplier.name}</Link>
        <button onClick={() => window.print()}>🖨️ Print receipt</button>
      </div>
      <div className="invoice receipt">
        {voided && <div className="receiptVoid" aria-label="Voided">VOID</div>}
        <header className="invoiceHead">
          <div>
            {settings?.logoUrl && <img className="invoiceLogo" src={settings.logoUrl} alt={settings.name} />}
            <h1>{settings?.name || "Pharmacy"}</h1>
            {settings?.address && <p>{settings.address}</p>}
            {settings?.phone && <p>Tel: {settings.phone}</p>}
            {settings?.panVat && <p>PAN/VAT: {settings.panVat}</p>}
          </div>
          <div className="invoiceMeta">
            <h2>{isCash ? "CASH PAYMENT RECEIPT" : "SUPPLIER PAYMENT RECEIPT"}</h2>
            <p className="receiptNo">Receipt No: <b>{number}</b></p>
            <p><b>Date:</b> {new Date(p.paidDate).toLocaleDateString()}</p>
            <p><b>Recorded:</b> {new Date(p.createdAt).toLocaleString()}</p>
          </div>
        </header>

        <table className="receiptTable">
          <tbody>
            <tr><th>Paid to (supplier)</th><td>{p.supplier.name}{p.supplier.company ? ` — ${p.supplier.company}` : ""}</td></tr>
            {(p.supplier.pan || p.supplier.panVat) && <tr><th>Supplier PAN</th><td>{p.supplier.pan || p.supplier.panVat}</td></tr>}
            <tr><th>Payment method</th><td>{p.method ? methodName[p.method] ?? p.method : "Not recorded (legacy entry)"}</td></tr>
            {p.method && p.method !== "CASH" && <tr><th>{refLabel[p.method] ?? "Reference"}</th><td>{p.reference || "—"}</td></tr>}
            {p.method === "CASH" && p.reference && <tr><th>Reference</th><td>{p.reference}</td></tr>}
            <tr className="receiptAmount"><th>Amount paid</th><td>{rs(p.amount)}</td></tr>
            {p.notes && <tr><th>Notes</th><td>{p.notes}</td></tr>}
            <tr><th>Recorded by</th><td>{p.createdBy?.name ?? "—"}</td></tr>
            {p.allocations.length > 0 && (
              <tr>
                <th>Applied to</th>
                <td>
                  {p.allocations.map((a) => (
                    <div key={a.id}>{a.purchase ? purchaseRef(a.purchase) : "Opening balance"}: {rs(a.amount)}</div>
                  ))}
                  {!voided && p.amount - applied > 0.004 && <div>Kept as supplier advance: {rs(p.amount - applied)}</div>}
                </td>
              </tr>
            )}
            {afterPayment && (
              <>
                <tr><th>Supplier balance after this payment</th><td>{afterPayment.payable > 0 ? `${rs(afterPayment.payable)} due` : afterPayment.advance > 0 ? "No amount due" : "Fully settled — Rs. 0.00 due"}</td></tr>
                {afterPayment.advance > 0 && <tr><th>Supplier advance after this payment</th><td>{rs(afterPayment.advance)}</td></tr>}
              </>
            )}
            {voided && releasedAllocations.length > 0 && (
              <tr>
                <th>Had been applied to (released when voided)</th>
                <td>
                  {releasedAllocations.map((a) => (
                    <div key={a.id}>{a.purchase ? purchaseRef(a.purchase) : "Opening balance"}: {rs(a.amount)}</div>
                  ))}
                </td>
              </tr>
            )}
            {voided && (
              <tr className="receiptVoidRow">
                <th>VOIDED</th>
                <td>
                  {p.voidedAt ? new Date(p.voidedAt).toLocaleString() : ""}{p.voidedBy ? ` by ${p.voidedBy.name}` : ""}{p.voidReason ? ` — ${p.voidReason}` : ""}. This payment no longer counts toward the supplier balance.
                </td>
              </tr>
            )}
          </tbody>
        </table>

        <div className="receiptSign">
          <div>Paid by (for {settings?.name || "the pharmacy"})</div>
          <div>Received by (for {p.supplier.name})</div>
        </div>
        <p className="invoiceFooter">Keep this receipt: {number} is the permanent reference for this payment.</p>
      </div>
    </section>
  );
}
