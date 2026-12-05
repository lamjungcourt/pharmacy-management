"use client";
import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { nepalDateTime } from "@/lib/nepal-time";

// Print-friendly customer statement. Navigation and buttons are hidden when printing
// (.noprint and the global print rules hide the sidebar and header).

type Entry = { date: string; type: string; reference: string; description: string; debit: number; credit: number; balance: number; invoiceNo?: string | null; method?: string | null; refundable?: number };
type Ledger = {
  customer: { id: number; name: string; phone?: string | null; email?: string | null; address?: string | null; panVat?: string | null; openingBalance: number };
  from: string | null; to: string | null; broughtForward: number; entries: Entry[]; totals: { debit: number; credit: number }; closingBalance: number;
};
type Settings = { name: string; address?: string; phone?: string; panVat?: string; logoUrl?: string };

const fmt = (n: number) => n.toFixed(2);
const bal = (n: number) => (n < -0.004 ? `${fmt(-n)} Cr` : n > 0.004 ? `${fmt(n)} Dr` : "0.00");
const day = (iso: string) => nepalDateTime(iso).replace(/,.*$/, "");
const typeLabel: Record<string, string> = {
  OPENING: "Opening balance", CREDIT_SALE: "Credit sale", RETURN: "Sales return", PAYMENT: "Payment received", ADJUSTMENT_DEBIT: "Adjustment (debit)", ADJUSTMENT_CREDIT: "Adjustment (credit)",
};

function Statement() {
  const sp = useSearchParams();
  const id = Number(sp.get("customer") ?? 0) || 0;
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [printedAt] = useState(() => nepalDateTime(new Date()));
  const params = new URLSearchParams(sp.toString());
  params.delete("customer");
  params.delete("autoprint");
  const autoprint = sp.get("autoprint") === "1";
  const printed = useRef(false);
  const qs = params.toString();

  useEffect(() => {
    if (!id) { setError("No customer selected"); return; }
    Promise.all([
      fetch(`/api/customers/${id}/ledger?${qs}`).then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load the ledger");
        return j;
      }),
      fetch("/api/settings").then((r) => r.json()),
    ])
      .then(([l, s]) => { setLedger(l); setSettings(s); })
      .catch((e) => setError(e.message));
  }, [id, qs]);

  // Opened with ?autoprint=1 (the "Print ledger" buttons): open the print dialog once the statement is on screen.
  useEffect(() => {
    if (!autoprint || printed.current || !ledger || !settings) return;
    printed.current = true;
    const t = setTimeout(() => window.print(), 400);
    return () => clearTimeout(t);
  }, [autoprint, ledger, settings]);

  if (error) return <section><p className="notice error">{error}</p></section>;
  if (!ledger || !settings) return <section><p>Loading…</p></section>;

  const from = sp.get("from");
  const to = sp.get("to");
  const period = from || to ? `${from ?? "beginning"} to ${to ?? "today"}` : "All transactions";
  const filtered = !!(sp.get("type") || sp.get("q"));
  const c = ledger.customer;

  return (
    <section className="invoiceWrap customerStatement" style={{ maxWidth: 960 }}>
      {/* Statement-only print rules (scoped to this page; the global print rules already hide the menu and header). */}
      <style>{`
        .customerStatement table td, .customerStatement table th { white-space: normal; }
        .customerStatement table td.num, .customerStatement table th.num { text-align: right; white-space: nowrap; }
        @media print {
          .subBanner, .appFooter { display: none !important; }
          .customerStatement { max-width: none !important; }
          .customerStatement table { width: 100%; font-size: 11px; }
          .customerStatement table td, .customerStatement table th { padding: 4px 6px; }
        }
      `}</style>
      <div className="noprint invoiceToolbar">
        <Link href={`/customers/ledger?customer=${id}${qs ? "&" + qs : ""}`} className="ghost" style={{ padding: "9px 14px", borderRadius: 8, textDecoration: "none" }}>← Customer Ledger</Link>
        <button onClick={() => window.print()}>🖨️ Print</button>
      </div>
      <div className="invoice" data-testid="customer-statement">
        <header className="invoiceHead">
          <div>
            {settings.logoUrl && <img className="invoiceLogo" src={settings.logoUrl} alt={settings.name} />}
            <h1>{settings.name}</h1>
            {settings.address && <p>{settings.address}</p>}
            {settings.phone && <p>Tel: {settings.phone}</p>}
            {settings.panVat && <p>PAN/VAT: {settings.panVat}</p>}
          </div>
          <div className="invoiceMeta">
            <h2>Customer Statement</h2>
            <p><b>Customer:</b> {c.name} (#{c.id})</p>
            {c.phone && <p>Phone: {c.phone}</p>}
            {c.email && <p>Email: {c.email}</p>}
            {c.address && <p>{c.address}</p>}
            {c.panVat && <p>PAN/VAT: {c.panVat}</p>}
            <p><b>Period:</b> {period}</p>
            <p><b>Currency:</b> NPR</p>
            <p><b>Printed:</b> {printedAt}</p>
          </div>
        </header>
        {filtered && <p className="muted">Filtered statement (some transaction types or references hidden); balances include all transactions.</p>}
        <table>
          <thead>
            <tr>
              <th>Date</th><th>Reference</th><th>Transaction Type</th><th>Details</th>
              <th className="num">Debit (NPR)</th><th className="num">Credit (NPR)</th><th className="num">Running Balance (NPR)</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td colSpan={6}><i>{from ? `Opening balance / brought forward before ${from}` : "Opening position"}</i></td>
              <td className="num">{bal(ledger.broughtForward)}</td>
            </tr>
            {ledger.entries.map((e, i) => (
              <tr key={i}>
                <td>{day(e.date)}</td>
                <td>{e.reference}</td>
                <td>{typeLabel[e.type] ?? e.type}</td>
                <td>
                  {e.description}
                  {e.type === "PAYMENT" ? ` · Method: ${e.method ?? "Not recorded"}` : ""}
                  {e.refundable && e.refundable > 0 ? ` · Rs. ${fmt(e.refundable)} refundable` : ""}
                </td>
                <td className="num">{e.debit ? fmt(e.debit) : ""}</td>
                <td className="num">{e.credit ? fmt(e.credit) : ""}</td>
                <td className="num">{bal(e.balance)}</td>
              </tr>
            ))}
            {!ledger.entries.length && <tr><td colSpan={7}>No transactions in this period.</td></tr>}
          </tbody>
        </table>
        <div className="invoiceTotals" style={{ maxWidth: 480 }}>
          <p>{from ? `Balance brought forward: Rs. ${bal(ledger.broughtForward)}` : `Opening balance: Rs. ${bal(c.openingBalance)} (included in the totals below)`}</p>
          <p>Total debits: Rs. {fmt(ledger.totals.debit)}</p>
          <p>Total credits: Rs. {fmt(ledger.totals.credit)}</p>
          <h2 data-testid="statement-closing">
            {ledger.closingBalance < -0.004 ? `Credit balance: Rs. ${fmt(-ledger.closingBalance)}` : `Closing balance due: Rs. ${fmt(Math.max(0, ledger.closingBalance))}`}
          </h2>
        </div>
        <p className="invoiceFooter">
          Debit (Dr) = credit sales (unpaid part) and debit adjustments · Credit (Cr) = payments, sales returns and credit adjustments · Dr balance = amount due from the customer · Cr balance = held in the customer's favour.
        </p>
      </div>
    </section>
  );
}

export default function CustomerLedgerPrint() {
  return (
    <Suspense fallback={<section><p>Loading…</p></section>}>
      <Statement />
    </Suspense>
  );
}
