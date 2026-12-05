"use client";
import { useEffect, useState, use } from "react";
import { buildInvoiceView } from "@/lib/invoice-view";

type SaleItem = {
  id: number;
  quantity: number;
  sellingRate: number;
  amount: number;
  discount?: number;
  vatAmount?: number | null;
  vatExempt?: boolean | null;
  medicine: { name: string; sku: string };
  batch: { batchNumber: string; expiryDate: string };
};
type Sale = {
  invoiceNo: string;
  saleDate: string;
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  vatRate?: number | null;
  vatMode?: "EXCLUSIVE" | "INCLUSIVE" | null;
  taxableAmount?: number | null;
  exemptAmount?: number | null;
  editCount?: number;
  paid: number;
  change: number;
  paymentMethod: string;
  customer?: { name: string; phone?: string } | null;
  cashier: { name: string };
  items: SaleItem[];
};
type Settings = {
  name: string;
  address?: string;
  phone?: string;
  panVat?: string;
  regNo?: string;
  email?: string;
  logoUrl?: string;
  vatRate: number;
};

export default function PrintInvoice({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [sale, setSale] = useState<Sale | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  // Pharmacy payment QR (optional). undefined = still loading; null = none / unavailable.
  const [qr, setQr] = useState<string | null | undefined>(undefined);
  const [qrReady, setQrReady] = useState(false);

  useEffect(() => {
    fetch(`/api/sales/${id}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load invoice");
        return j;
      })
      .then((j) => {
        setSale(j.sale);
        setSettings(j.settings);
      })
      .catch((e) => setError(e.message));
  }, [id]);

  useEffect(() => {
    fetch("/api/settings/payment-qr")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => setQr(j?.qr ?? null))
      .catch(() => setQr(null)); // no QR: the bill prints exactly as before
  }, []);

  // Print once the bill is loaded and the QR (if any) has finished loading, so the QR
  // is never missing from the paper. A QR that fails to load never blocks printing.
  const readyToPrint = !!sale && qr !== undefined && (qr === null || qrReady);
  useEffect(() => {
    if (readyToPrint) {
      const t = setTimeout(() => window.print(), 300);
      return () => clearTimeout(t);
    }
  }, [readyToPrint]);
  useEffect(() => {
    if (!qr || qrReady) return;
    const t = setTimeout(() => setQrReady(true), 3000);
    return () => clearTimeout(t);
  }, [qr, qrReady]);

  if (error) return <section><p className="notice error">{error}</p></section>;
  if (!sale || !settings) return <section><p>Loading invoice…</p></section>;
  // RC3 bills carry their own VAT snapshot (rate / mode / taxable / exempt at the time of
  // sale) — the bill always prints what was charged, never today's settings.
  const view = buildInvoiceView(sale);

  return (
    <section className="invoiceWrap">
      <div className="noprint invoiceToolbar">
        <button onClick={() => window.print()}>🖨️ Print</button>
        <button className="ghost" onClick={() => window.close()}>Close</button>
      </div>
      <div className="invoice">
        <header className="invoiceHead">
          <div>
            {settings.logoUrl && <img className="invoiceLogo" src={settings.logoUrl} alt={settings.name} />}
            <h1>{settings.name}</h1>
            {settings.address && <p>{settings.address}</p>}
            {settings.phone && <p>Tel: {settings.phone}</p>}
            {settings.email && <p>Email: {settings.email}</p>}
            {settings.panVat && <p>PAN/VAT: {settings.panVat}</p>}
            {settings.regNo && <p>Reg. No: {settings.regNo}</p>}
          </div>
          <div className="invoiceMeta">
            <h2>Invoice</h2>
            <p><b>No:</b> {sale.invoiceNo}</p>
            <p><b>Date:</b> {new Date(sale.saleDate).toLocaleString()}</p>
            <p><b>Cashier:</b> {sale.cashier.name}</p>
            {(sale.editCount ?? 0) > 0 && <p><b>Revised:</b> {sale.editCount} time(s)</p>}
            {sale.customer && <p><b>Customer:</b> {sale.customer.name}{sale.customer.phone ? ` (${sale.customer.phone})` : ""}</p>}
          </div>
        </header>
        {!view.hasVatDetail ? (
          <>
            {/* Bill recorded before RC3: printed exactly as it was. */}
            <table>
              <thead>
                <tr><th>Medicine</th><th>Batch</th><th>Expiry</th><th>Qty</th><th>Rate</th><th>Amount</th></tr>
              </thead>
              <tbody>
                {sale.items.map((it) => (
                  <tr key={it.id}>
                    <td>{it.medicine.name}</td>
                    <td>{it.batch.batchNumber}</td>
                    <td>{new Date(it.batch.expiryDate).toLocaleDateString()}</td>
                    <td>{it.quantity}</td>
                    <td>{it.sellingRate.toFixed(2)}</td>
                    <td>{it.amount.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="invoiceTotals">
              <p>Subtotal: Rs. {sale.subtotal.toFixed(2)}</p>
              <p>Discount: Rs. {sale.discount.toFixed(2)}</p>
              {sale.tax > 0 ? <p>VAT: Rs. {sale.tax.toFixed(2)}</p> : <p>VAT: not applied</p>}
              <h2>Total: Rs. {sale.total.toFixed(2)}</h2>
              <p>Paid ({sale.paymentMethod}): Rs. {sale.paid.toFixed(2)}</p>
              <p>Change: Rs. {sale.change.toFixed(2)}</p>
            </div>
          </>
        ) : (
          <>
            <div className="invoiceLinesWrap">
            <table className="invoiceLines" data-testid="invoice-lines">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Medicine</th>
                  <th className="num">Qty</th>
                  <th className="num">Unit price</th>
                  <th className="num">Discount</th>
                  <th>VAT class</th>
                  <th className="num">Taxable</th>
                  <th className="num">VAT</th>
                  <th className="num">Amount</th>
                </tr>
              </thead>
              <tbody>
                {view.lines.map((l, i) => (
                  <tr key={sale.items[i].id} data-testid={`invoice-line-${l.no}`}>
                    <td>{l.no}</td>
                    <td>
                      {l.name}
                      {l.batch && <small className="invoiceSub">Batch {l.batch}{l.expiry ? ` · Exp ${new Date(l.expiry).toLocaleDateString()}` : ""}</small>}
                    </td>
                    <td className="num">{l.quantity}</td>
                    <td className="num">{l.unitPrice.toFixed(2)}</td>
                    <td className="num">{l.discount ? l.discount.toFixed(2) : "—"}</td>
                    <td>{l.vatClass === "EXEMPT" ? "VAT exempt" : l.vatClass === "APPLICABLE" ? `VAT ${view.vatRate}%` : "No VAT"}</td>
                    <td className="num">{l.taxable != null ? l.taxable.toFixed(2) : "—"}</td>
                    <td className="num">{l.vat != null ? l.vat.toFixed(2) : "—"}</td>
                    <td className="num">{l.total.toFixed(2)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
            </div>
            <table className="invoiceVatSummary" data-testid="invoice-vat">
              <caption>VAT summary</caption>
              <tbody>
                <tr><td>Subtotal (before discount)</td><td className="num">Rs. {view.summary.subtotal.toFixed(2)}</td></tr>
                <tr><td>Discount</td><td className="num">{view.summary.discount ? `- Rs. ${view.summary.discount.toFixed(2)}` : "Rs. 0.00"}</td></tr>
                {view.vatCharged && <tr data-testid="sum-taxable"><td>Taxable amount{view.pricesIncludeVat ? " (excl. VAT)" : ""}</td><td className="num">Rs. {view.summary.taxable.toFixed(2)}</td></tr>}
                {view.vatCharged && <tr data-testid="sum-vat-rate"><td>VAT @ {view.summary.vatRate}% on taxable amount</td><td className="num">Rs. {view.summary.totalVat.toFixed(2)}</td></tr>}
                <tr data-testid="sum-exempt"><td>VAT-exempt amount (no VAT)</td><td className="num">Rs. {view.summary.exempt.toFixed(2)}</td></tr>
                {view.summary.noVat > 0 && <tr data-testid="sum-novat"><td>Sold without VAT (VAT not charged on this bill)</td><td className="num">Rs. {view.summary.noVat.toFixed(2)}</td></tr>}
                <tr data-testid="sum-total-vat"><td><b>Total VAT</b>{view.pricesIncludeVat ? " (included in prices)" : ""}</td><td className="num"><b>Rs. {view.summary.totalVat.toFixed(2)}</b></td></tr>
                <tr className="grand" data-testid="sum-grand"><td><b>Grand total payable</b></td><td className="num"><b>Rs. {view.summary.grandTotal.toFixed(2)}</b></td></tr>
                <tr><td>Paid ({sale.paymentMethod})</td><td className="num">Rs. {view.summary.paid.toFixed(2)}</td></tr>
                <tr><td>Change</td><td className="num">Rs. {view.summary.change.toFixed(2)}</td></tr>
              </tbody>
            </table>
            {!view.vatCharged && <p className="invoiceNote">VAT was not charged on this bill.</p>}
            {view.pricesIncludeVat && <p className="invoiceNote">Prices include VAT.</p>}
            {!view.check.ok && (
              <p className="notice error noprint" data-testid="invoice-check">⚠️ This bill does not add up ({view.check.problems.join("; ")}). Please tell the Pharmacy Admin.</p>
            )}
          </>
        )}
        {qr && (
          <div className="invoiceQr" data-testid="invoice-qr" style={{ textAlign: "center", margin: "14px 0 4px" }}>
            <img src={qr} alt="Payment QR code" onLoad={() => setQrReady(true)} onError={() => setQrReady(true)} style={{ width: 140, height: 140, objectFit: "contain" }} />
            <p style={{ margin: "4px 0 0", fontSize: 13 }}>Scan to pay</p>
          </div>
        )}
        <p className="invoiceFooter">Thank you for your purchase. Please retain this receipt.</p>
      </div>
    </section>
  );
}
