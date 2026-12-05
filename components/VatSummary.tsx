"use client";
// RC3: VAT summary panel (Reports page). Figures come from /api/reports/vat.
import { useEffect, useState } from "react";

type Vat = {
  sales: { bills: number; taxableValue: number; nonTaxableValue: number; exemptValue: number; noVatValue: number; vat: number; total: number; byRate: { rate: number | null; bills: number; taxableValue: number; vat: number }[] };
  salesReturns: { count: number; value: number; vat: number; returns: { returnId: number; returnNo: string | null; invoiceNo: string; date: string; value: number; vat: number }[] };
  invoices: { saleId: number; invoiceNo: string; date: string; vatRate: number | null; taxable: number; exempt: number; noVat: number; vat: number; total: number }[];
  outputVat: number;
  purchases: { count: number; taxableValue: number; nonTaxableValue: number; vat: number };
  purchaseReturns: { count: number; value: number; vat: number };
  inputVat: number;
  vatPayable: number;
  reconciliation: { salesChecked: number; preRc3Sales: number; purchasesChecked: number; mismatches: { kind: string; id: number; ref: string; detail: string }[] };
};

const rs = (n: number) => `Rs. ${n.toFixed(2)}`;

export default function VatSummary({ from, to, reloadKey }: { from: string; to: string; reloadKey: number }) {
  const [v, setV] = useState<Vat | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    const p = new URLSearchParams();
    if (from) p.set("from", from);
    if (to) p.set("to", to);
    fetch("/api/reports/vat?" + p.toString())
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load the VAT summary");
        setV(j);
        setErr("");
      })
      .catch((e) => setErr(e.message));
    // Reloads when the Reports page applies its date range (reloadKey), not on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadKey]);

  if (err) return <p className="notice error">{err}</p>;
  if (!v) return <p>Loading VAT summary…</p>;
  const m = v.reconciliation.mismatches;
  return (
    <div className="panel" data-testid="vat-summary">
      <p className="muted" style={{ marginTop: 0 }}>{from || to ? `${from || "…"} to ${to || "today"}` : "This month so far"} · voided sales and purchases excluded</p>
      <div style={{ overflowX: "auto" }}>
        <table style={{ maxWidth: 640 }}>
          <tbody>
            <tr><th colSpan={2} style={{ textAlign: "left" }}>Output VAT (sales)</th></tr>
            <tr><td>Taxable sales (excl. VAT) — {v.sales.bills} bills</td><td style={{ textAlign: "right" }}>{rs(v.sales.taxableValue)}</td></tr>
            <tr><td>VAT-exempt medicines</td><td style={{ textAlign: "right" }}>{rs(v.sales.exemptValue)}</td></tr>
            {v.sales.noVatValue > 0 && <tr><td>Sold without VAT (VAT switched off on the bill / earlier bills)</td><td style={{ textAlign: "right" }}>{rs(v.sales.noVatValue)}</td></tr>}
            <tr><td>VAT on sales</td><td style={{ textAlign: "right" }}>{rs(v.sales.vat)}</td></tr>
            <tr><td>Less VAT on customer returns ({v.salesReturns.count})</td><td style={{ textAlign: "right" }}>-{rs(v.salesReturns.vat)}</td></tr>
            <tr><td><b>Net output VAT</b></td><td style={{ textAlign: "right" }}><b>{rs(v.outputVat)}</b></td></tr>
            <tr><th colSpan={2} style={{ textAlign: "left", paddingTop: 12 }}>Input VAT (purchases)</th></tr>
            <tr><td>Taxable purchases (excl. VAT) — {v.purchases.count} invoices</td><td style={{ textAlign: "right" }}>{rs(v.purchases.taxableValue)}</td></tr>
            <tr><td>Exempt / no-VAT purchases</td><td style={{ textAlign: "right" }}>{rs(v.purchases.nonTaxableValue)}</td></tr>
            <tr><td>VAT on purchases</td><td style={{ textAlign: "right" }}>{rs(v.purchases.vat)}</td></tr>
            <tr><td>Less VAT on purchase returns ({v.purchaseReturns.count})</td><td style={{ textAlign: "right" }}>-{rs(v.purchaseReturns.vat)}</td></tr>
            <tr><td><b>Net input VAT</b></td><td style={{ textAlign: "right" }}><b>{rs(v.inputVat)}</b></td></tr>
            <tr><td style={{ paddingTop: 12 }}><b>{v.vatPayable >= 0 ? "VAT payable" : "VAT refundable / carried forward"}</b></td><td style={{ textAlign: "right", paddingTop: 12 }}><b data-testid="vat-payable">{rs(Math.abs(v.vatPayable))}</b></td></tr>
          </tbody>
        </table>
      </div>
      {v.sales.byRate.length > 0 && (
        <p className="muted">
          By rate: {v.sales.byRate.map((r) => `${r.rate == null ? "bills before RC3" : `${r.rate}%`}: ${r.bills} bills, VAT ${rs(r.vat)}`).join(" · ")}
        </p>
      )}
      <details data-testid="vat-register">
        <summary>Bill-by-bill VAT register ({v.invoices.length} bills{v.salesReturns.count ? `, ${v.salesReturns.count} returns` : ""}) — adds up to the totals above</summary>
        <div style={{ overflowX: "auto" }}>
          <table>
            <thead><tr><th>Invoice</th><th>Date</th><th style={{ textAlign: "right" }}>Taxable</th><th style={{ textAlign: "right" }}>VAT</th><th style={{ textAlign: "right" }}>Exempt</th><th style={{ textAlign: "right" }}>No VAT</th><th style={{ textAlign: "right" }}>Total</th></tr></thead>
            <tbody>
              {v.invoices.map((i) => (
                <tr key={i.saleId}>
                  <td><a href={`/billing/print/${i.saleId}`} target="_blank" rel="noreferrer">{i.invoiceNo}</a></td>
                  <td>{new Date(i.date).toLocaleDateString()}</td>
                  <td style={{ textAlign: "right" }}>{i.taxable.toFixed(2)}</td>
                  <td style={{ textAlign: "right" }}>{i.vat.toFixed(2)}</td>
                  <td style={{ textAlign: "right" }}>{i.exempt.toFixed(2)}</td>
                  <td style={{ textAlign: "right" }}>{i.noVat.toFixed(2)}</td>
                  <td style={{ textAlign: "right" }}>{i.total.toFixed(2)}</td>
                </tr>
              ))}
              {v.salesReturns.returns.map((r) => (
                <tr key={`r${r.returnId}`} className="muted">
                  <td>{r.returnNo ?? `Return #${r.returnId}`} (of {r.invoiceNo})</td>
                  <td>{new Date(r.date).toLocaleDateString()}</td>
                  <td></td>
                  <td style={{ textAlign: "right" }}>-{r.vat.toFixed(2)}</td>
                  <td></td><td></td>
                  <td style={{ textAlign: "right" }}>-{r.value.toFixed(2)}</td>
                </tr>
              ))}
              <tr>
                <td colSpan={2}><b>Totals</b></td>
                <td style={{ textAlign: "right" }}><b>{v.sales.taxableValue.toFixed(2)}</b></td>
                <td style={{ textAlign: "right" }}><b>{v.outputVat.toFixed(2)}</b></td>
                <td style={{ textAlign: "right" }}><b>{v.sales.exemptValue.toFixed(2)}</b></td>
                <td style={{ textAlign: "right" }}><b>{v.sales.noVatValue.toFixed(2)}</b></td>
                <td style={{ textAlign: "right" }}><b>{(v.sales.total - v.salesReturns.value).toFixed(2)}</b></td>
              </tr>
            </tbody>
          </table>
        </div>
      </details>
      <p className={m.length ? "notice error" : "notice"} data-testid="vat-reconciliation">
        {m.length
          ? `⚠️ ${m.length} record(s) do not add up — please check: ${m.slice(0, 10).map((x) => `${x.ref} (${x.detail})`).join("; ")}`
          : `✅ Reconciled: ${v.reconciliation.salesChecked} bills and ${v.reconciliation.purchasesChecked} purchases add up exactly (line VAT = bill VAT, totals match).`}
        {v.reconciliation.preRc3Sales > 0 && ` ${v.reconciliation.preRc3Sales} bill(s) from before RC3 are reported as stored.`}
      </p>
    </div>
  );
}
