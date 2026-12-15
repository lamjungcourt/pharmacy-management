"use client";
import PurchaseEditModal from "@/components/PurchaseEditModal";
import PurchaseAmendModal from "@/components/PurchaseAmendModal";
import { useIsPharmacyAdmin } from "@/components/useIsPharmacyAdmin";
import { useCallback, useEffect, useState, use } from "react";
import Link from "next/link";
import SupplierPaymentModal, { type PaymentResult } from "@/components/SupplierPaymentModal";
import ConfirmReasonDialog from "@/components/ConfirmReasonDialog";
import { formatAD, formatDual } from "@/lib/nepali-date";

type Allocation = {
  id: number;
  amount: number;
  createdAt: string;
  releasedAt?: string | null;
  releaseReason?: string | null;
  payment?: { id: number; paymentNo: string | null; source: string; method: string | null; reference: string | null; paidDate: string; status: string } | null;
  purchaseReturn?: { id: number; returnNo: string | null; returnDate: string } | null;
};
type ReturnRow = { id: number; returnNo: string | null; returnDate: string; totalAmount: number; reason?: string | null; createdBy?: { name: string } | null };
const methodLabel: Record<string, string> = { CASH: "Cash", BANK: "Bank", CHEQUE: "Cheque", WALLET: "Wallet", CARD: "Card" };

type Item = {
  id: number; quantity: number; freeQuantity: number; purchaseRate: number; sellingRate: number;
  discount: number; vat: number; vatRate?: number | null; amount: number; ccRate?: number | null; mrp?: number | null; medicineId: number;
  medicine: { name: string; genericName?: string | null; strength?: string | null; dosageForm?: string | null; unit?: string | null };
  batch: { batchNumber: string; expiryDate: string };
};
type Purchase = {
  id: number; invoiceNo?: string | null; purchaseDate: string; status: string;
  subtotal: number; discountAmount: number; vatAmount: number; totalAmount: number; paidAmount: number;
  invoiceDiscount: number; discountPercent?: number | null; roundOff: boolean; roundingAmount: number;
  returnedAmount: number; dueAmount: number;
  cancelledAt?: string | null; cancelReason?: string | null; cancelledBy?: { name: string } | null;
  allocations: Allocation[]; returns: ReturnRow[];
  paymentType: "CASH" | "CREDIT"; paidDate?: string | null; creditDueDate?: string | null;
  invoiceFileUrl?: string | null; invoiceFileName?: string | null;
  supplier?: { id: number; name: string; address?: string; phone?: string; email?: string; panVat?: string; pan?: string; vatNo?: string } | null;
  createdBy?: { name: string } | null;
  items: Item[];
};
type Settings = { name: string; address?: string; phone?: string; panVat?: string; regNo?: string; email?: string; logoUrl?: string };

export default function PurchaseDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [purchase, setPurchase] = useState<Purchase | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [paying, setPaying] = useState(false);
  const [voiding, setVoiding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [amending, setAmending] = useState(false);
  const isAdmin = useIsPharmacyAdmin();

  const load = useCallback(() => {
    fetch(`/api/purchases/${id}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load purchase");
        return j;
      })
      .then((j) => { setPurchase(j.purchase); setSettings(j.settings); })
      .catch((e) => setError(e.message));
  }, [id]);

  useEffect(() => { load(); }, [load]);

  if (error) return <section><p className="notice error">{error}</p></section>;
  if (!purchase || !settings) return <section><p>Loading…</p></section>;

  const cancelled = purchase.status === "CANCELLED";
  const due = cancelled ? 0 : purchase.dueAmount;
  // One line per payment / return (a payment can settle this purchase in more than one
  // step). Only active allocations count; released ones are shown as history below.
  const released = purchase.allocations.filter((a) => a.releasedAt);
  const settlements = Object.values(
    purchase.allocations.filter((a) => !a.releasedAt).reduce<Record<string, Allocation>>((acc, a) => {
      const k = a.payment ? `p${a.payment.id}` : `r${a.purchaseReturn?.id}`;
      acc[k] = acc[k] ? { ...acc[k], amount: Math.round((acc[k].amount + a.amount) * 100) / 100 } : { ...a };
      return acc;
    }, {})
  );

  function paid(r: PaymentResult) {
    setPaying(false);
    setMsg(`✅ ${r.payment.paymentNo}: Rs. ${r.payment.amount.toFixed(2)} recorded.` + (r.advanceFromThisPayment > 0 ? ` Rs. ${r.advanceFromThisPayment.toFixed(2)} kept as supplier advance.` : ""));
    load();
  }

  async function voidPurchase(reason: string) {
    const r = await fetch(`/api/purchases/${id}/void`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error ?? "Could not void purchase");
    setVoiding(false);
    setMsg(`Purchase voided. Stock reversed.${j.releasedPayments > 0 ? ` Rs. ${j.releasedPayments.toFixed(2)} already paid was re-applied to other dues or kept as supplier advance.` : ""}`);
    load();
  }

  return (
    <section className="invoiceWrap">
      <div className="noprint invoiceToolbar">
        <Link href="/purchases" className="ghost" style={{ padding: "9px 14px", borderRadius: 8, textDecoration: "none" }}>← Purchases</Link>
        {!cancelled && purchase.supplier && due > 0 && <button className="ghost" onClick={() => setPaying(true)}>💵 Record payment</button>}
        {!cancelled && isAdmin && <button className="ghost" onClick={() => { setMsg(""); setAmending(true); }} data-testid="amend-purchase">➕ Add medicines</button>}
        {!cancelled && <button className="ghost" onClick={() => { setMsg(""); setEditing(true); }} data-testid="edit-purchase">✏️ Edit purchase</button>}
        {!cancelled && <button className="ghost danger" onClick={() => setVoiding(true)}>Void purchase</button>}
        <button onClick={() => window.print()}>🖨️ Print</button>
      </div>
      {msg && <p className="notice noprint">{msg}</p>}
      {amending && <PurchaseAmendModal purchaseId={purchase.id} onClose={() => setAmending(false)} onDone={(m) => { setAmending(false); setMsg(m); load(); }} />}
      {editing && <PurchaseEditModal purchase={purchase as any} onClose={() => setEditing(false)} onSaved={(m) => { setEditing(false); setMsg(m); load(); }} />}
      {cancelled && (
        <p className="notice error">
          This purchase was voided{purchase.cancelledAt ? ` on ${new Date(purchase.cancelledAt).toLocaleString()}` : ""}
          {purchase.cancelledBy ? ` by ${purchase.cancelledBy.name}` : ""}{purchase.cancelReason ? ` — ${purchase.cancelReason}` : ""}.
        </p>
      )}
      {/* Print rules for this invoice only: fit the page width (A4 or narrower) and leave
          out the trial banner and support footer; the menu and buttons are already hidden. */}
      <style>{`
        @media print {
          .subBanner, .appFooter { display: none !important; }
          .purchaseInvoice table { width: 100%; font-size: 10.5px; }
          .purchaseInvoice table td, .purchaseInvoice table th { padding: 3px 5px; white-space: normal; }
          .purchaseInvoice .invoiceTotals { font-size: 12px; }
        }
      `}</style>
      <div className="invoice purchaseInvoice">
        <header className="invoiceHead">
          <div>
            {settings.logoUrl && <img className="invoiceLogo" src={settings.logoUrl} alt={settings.name} />}
            <h1>{settings.name}</h1>
            {settings.address && <p>{settings.address}</p>}
            {settings.phone && <p>Tel: {settings.phone}</p>}
            {settings.panVat && <p>PAN/VAT: {settings.panVat}</p>}
          </div>
          <div className="invoiceMeta">
            <h2>Purchase Invoice</h2>
            <p><b>Invoice No:</b> {purchase.invoiceNo ?? `#${purchase.id}`}</p>
            <p><b>Purchase ID:</b> {purchase.id}</p>
            <p><b>Date:</b> <span data-testid="purchase-date">{formatDual(purchase.purchaseDate)}</span></p>
            <p><b>Payment:</b> {purchase.paymentType === "CASH" ? "Cash" : "Credit"}
              {purchase.paymentType === "CASH" && purchase.paidDate ? ` — paid ${formatDual(purchase.paidDate)}` : ""}
            </p>
            <p><b>Status:</b> {cancelled ? "VOIDED" : `${purchase.status} ${due > 0 ? "(Due)" : "(Paid)"}`}</p>
            {purchase.createdBy && <p><b>Recorded by:</b> {purchase.createdBy.name}</p>}
          </div>
        </header>

        <div className="grid" style={{ gridTemplateColumns: "1fr 1fr", marginBottom: 16 }}>
          <div>
            <h3 style={{ margin: "0 0 6px" }}>Supplier</h3>
            {purchase.supplier ? (
              <>
                <p style={{ margin: "2px 0" }}><Link href={`/suppliers/${purchase.supplier.id}`}>{purchase.supplier.name}</Link></p>
                {purchase.supplier.address && <p style={{ margin: "2px 0" }}>{purchase.supplier.address}</p>}
                {purchase.supplier.phone && <p style={{ margin: "2px 0" }}>Tel: {purchase.supplier.phone}</p>}
                {(purchase.supplier.pan || purchase.supplier.panVat) && <p style={{ margin: "2px 0" }}>PAN: {purchase.supplier.pan || purchase.supplier.panVat}</p>}
                {purchase.supplier.vatNo && <p style={{ margin: "2px 0" }}>VAT No: {purchase.supplier.vatNo}</p>}
              </>
            ) : <p>—</p>}
          </div>
        </div>

        {(() => {
          // New purchases carry one invoice-level discount (shown at the bottom); older
          // purchases keep their per-line discounts exactly as recorded.
          const invoiceMode = purchase.invoiceDiscount > 0 || purchase.discountPercent != null || purchase.roundOff;
          const anyVat = purchase.items.some((it) => it.vat > 0);
          const anyCc = purchase.items.some((it) => it.ccRate != null);
          const anyMrp = purchase.items.some((it) => it.mrp != null);
          const pack = (m: Item["medicine"]) => [m.strength, m.dosageForm].filter(Boolean).join(" ") || (m.unit && m.unit !== "unit" ? m.unit : "—");
          const discountShown = invoiceMode ? purchase.invoiceDiscount : purchase.discountAmount;
          const pct = purchase.discountPercent ?? (purchase.subtotal > 0 && discountShown > 0 ? (discountShown / purchase.subtotal) * 100 : null);
          return (
            <>
              <table data-testid="purchase-items">
                <thead>
                  <tr>
                    <th>SN</th><th>Description</th><th>Pack</th><th>Batch</th><th>Expiry</th>
                    <th>Qty</th><th style={{ textAlign: "right" }}>Rate</th>{anyCc && <th style={{ textAlign: "right" }}>CC rate</th>}<th style={{ textAlign: "right" }}>Sell</th>{anyMrp && <th style={{ textAlign: "right" }}>MRP</th>}
                    {!invoiceMode && <th style={{ textAlign: "right" }}>Discount</th>}{anyVat && <th style={{ textAlign: "right" }}>VAT</th>}<th style={{ textAlign: "right" }}>Amount</th>
                  </tr>
                </thead>
                <tbody>
                  {purchase.items.map((it, i) => (
                    <tr key={it.id}>
                      <td>{i + 1}</td>
                      <td>{it.medicine.name}{it.medicine.genericName ? <span className="muted"> ({it.medicine.genericName})</span> : null}</td>
                      <td>{pack(it.medicine)}</td>
                      <td>{it.batch.batchNumber}</td>
                      <td>{formatAD(it.batch.expiryDate).slice(3)}</td>
                      <td style={{ whiteSpace: "nowrap" }}>{it.quantity}{it.freeQuantity > 0 && <b> + {it.freeQuantity} FREE</b>}</td>
                      <td style={{ textAlign: "right" }}>{it.purchaseRate.toFixed(2)}</td>
                      {anyCc && <td style={{ textAlign: "right" }}>{it.ccRate != null ? it.ccRate.toFixed(2) : "—"}</td>}
                      <td style={{ textAlign: "right" }}>{it.sellingRate.toFixed(2)}</td>
                      {anyMrp && <td style={{ textAlign: "right" }}>{it.mrp != null ? it.mrp.toFixed(2) : "—"}</td>}
                      {!invoiceMode && <td style={{ textAlign: "right" }}>{it.discount.toFixed(2)}</td>}
                      {anyVat && <td style={{ textAlign: "right" }}>{it.vat.toFixed(2)}</td>}
                      <td style={{ textAlign: "right" }}>{(invoiceMode ? it.quantity * it.purchaseRate + it.vat : it.amount).toFixed(2)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {anyCc && <p className="muted" style={{ margin: "6px 0 0" }}>CC rate: rate quoted for the free units (for information; free units are not charged).</p>}

              <div className="invoiceTotals" data-testid="purchase-invoice-totals">
                <p>Total: Rs. {purchase.subtotal.toFixed(2)}</p>
                <p>Less Discount{pct ? ` (${pct.toFixed(2)}%)` : ""}{invoiceMode ? " — invoice discount" : ""}: Rs. {discountShown.toFixed(2)}</p>
                {purchase.vatAmount > 0 && <p>VAT: Rs. {purchase.vatAmount.toFixed(2)}</p>}
                {purchase.roundOff && <p>Rounding: {purchase.roundingAmount < 0 ? "-" : ""}Rs. {Math.abs(purchase.roundingAmount).toFixed(2)}</p>}
                <h2>Net Total: Rs. {purchase.totalAmount.toFixed(2)}</h2>
                <p>Paid: Rs. {purchase.paidAmount.toFixed(2)}</p>
                {purchase.returnedAmount > 0 && <p>Returned (credit): Rs. {purchase.returnedAmount.toFixed(2)}</p>}
                <p>Due: Rs. {due.toFixed(2)}</p>
              </div>
            </>
          );
        })()}
        {settlements.length > 0 && (
          <div style={{ marginTop: 18 }}>
            <h3 style={{ margin: "0 0 6px" }}>How this purchase was settled</h3>
            <table>
              <thead><tr><th>Date</th><th>Payment / return</th><th>Method</th><th>Reference</th><th style={{ textAlign: "right" }}>Amount</th></tr></thead>
              <tbody>
                {settlements.map((a) => (
                  <tr key={a.id}>
                    <td>{formatDual(a.payment?.paidDate ?? a.purchaseReturn?.returnDate ?? null)}</td>
                    <td>
                      {a.payment ? <Link href={`/suppliers/payments/${a.payment.id}`}>{a.payment.paymentNo ?? `#${a.payment.id}`}</Link> : (a.purchaseReturn?.returnNo ?? `Return #${a.purchaseReturn?.id}`)}
                      {a.payment?.source === "PURCHASE_UPFRONT" && <span className="muted"> · paid at purchase</span>}
                      {a.payment && a.payment.source !== "PURCHASE_UPFRONT" && new Date(a.payment.paidDate) < new Date(purchase.purchaseDate) && <span className="muted"> · supplier advance</span>}
                      {a.purchaseReturn && <span className="muted"> · purchase return</span>}
                    </td>
                    <td>{a.payment?.method ? methodLabel[a.payment.method] : "—"}</td>
                    <td>{a.payment?.reference || "—"}</td>
                    <td style={{ textAlign: "right" }}>Rs. {a.amount.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {released.length > 0 && (
          <div style={{ marginTop: 18 }} className="noprint">
            <h3 style={{ margin: "0 0 6px" }}>Allocation history (released)</h3>
            <p className="muted" style={{ margin: "0 0 6px" }}>Kept for audit — these no longer count toward this purchase.</p>
            <table>
              <thead><tr><th>Applied</th><th>Payment / return</th><th style={{ textAlign: "right" }}>Amount</th><th>Released</th><th>Reason</th></tr></thead>
              <tbody>
                {released.map((a) => (
                  <tr key={a.id} className="muted">
                    <td>{new Date(a.createdAt).toLocaleDateString()}</td>
                    <td>{a.payment ? (a.payment.paymentNo ?? `#${a.payment.id}`) : (a.purchaseReturn?.returnNo ?? `Return #${a.purchaseReturn?.id}`)}</td>
                    <td style={{ textAlign: "right" }}>Rs. {a.amount.toFixed(2)}</td>
                    <td>{a.releasedAt ? new Date(a.releasedAt).toLocaleString() : ""}</td>
                    <td>{({ PAYMENT_VOID: "Payment voided", PURCHASE_VOID: "Purchase voided", RETURN_PRIORITY: "Return credited first", RECONCILE_REBUILD: "Reconciliation rebuild", BACKFILL_REBUILD: "Data upgrade" } as Record<string, string>)[a.releaseReason ?? ""] ?? a.releaseReason}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {purchase.returns.length > 0 && (
          <div style={{ marginTop: 18 }}>
            <h3 style={{ margin: "0 0 6px" }}>Returns against this purchase</h3>
            <table>
              <thead><tr><th>Return</th><th>Date</th><th>Reason</th><th style={{ textAlign: "right" }}>Credit</th></tr></thead>
              <tbody>
                {purchase.returns.map((r) => (
                  <tr key={r.id}>
                    <td>{r.returnNo ?? `#${r.id}`}</td>
                    <td>{formatDual(r.returnDate)}</td>
                    <td>{r.reason || "—"}</td>
                    <td style={{ textAlign: "right" }}>Rs. {r.totalAmount.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p className="invoiceFooter">Internal purchase record — not a document issued to the supplier.</p>
        {purchase.invoiceFileUrl && (
          <div className="noprint" style={{ marginTop: 18, borderTop: "1px dashed #ccc", paddingTop: 14 }}>
            <h3 style={{ margin: "0 0 8px" }}>📎 Attached vendor invoice{purchase.invoiceFileName ? `: ${purchase.invoiceFileName}` : ""}</h3>
            {purchase.invoiceFileUrl.startsWith("data:image") ? (
              <a href={purchase.invoiceFileUrl} target="_blank" rel="noreferrer">
                <img src={purchase.invoiceFileUrl} alt="Attached invoice" style={{ maxWidth: 320, borderRadius: 8, border: "1px solid #ddd" }} />
              </a>
            ) : (
              <a href={purchase.invoiceFileUrl} target="_blank" rel="noreferrer">Open attached file</a>
            )}
          </div>
        )}
      </div>
      {paying && purchase.supplier && (
        <SupplierPaymentModal supplierId={purchase.supplier.id} fromPurchase={{ id: purchase.id, ref: purchase.invoiceNo ?? `PUR-${String(purchase.id).padStart(6, "0")}` }} onClose={() => setPaying(false)} onSaved={paid} />
      )}
      {voiding && (
        <ConfirmReasonDialog
          title={`Void purchase ${purchase.invoiceNo ?? `#${purchase.id}`}?`}
          message="The stock from this purchase is removed again and the purchase is marked as voided (it stays in the history)."
          warning={
            purchase.supplier && purchase.paidAmount > 0 ? (
              <>Rs. {purchase.paidAmount.toFixed(2)} has already been paid against this purchase. It will be applied to this supplier&apos;s other unpaid purchases, and anything left becomes <b>supplier advance</b> (used automatically for future purchases).</>
            ) : undefined
          }
          confirmLabel="Void purchase"
          onConfirm={voidPurchase}
          onClose={() => setVoiding(false)}
        />
      )}
    </section>
  );
}
