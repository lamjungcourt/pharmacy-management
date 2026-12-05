"use client";
import { Suspense, use, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { formatDual } from "@/lib/nepali-date";

type Entry = { date: string; type: string; reference: string; description: string; debit: number; credit: number; balance: number; method?: string | null; transactionRef?: string | null };
type Ledger = {
  supplier: { id: number; name: string; company?: string | null };
  from: string | null;
  to: string | null;
  broughtForward: number;
  entries: Entry[];
  totals: { debit: number; credit: number };
  closingBalance: number;
};
type Settings = { name: string; address?: string; phone?: string; panVat?: string; logoUrl?: string };

const fmt = (n: number) => n.toFixed(2);
const bal = (n: number) => (n < -0.004 ? `${fmt(-n)} Advance` : n > 0.004 ? `${fmt(n)} Due` : "0.00");
const typeLabel: Record<string, string> = {
  OPENING: "Opening", PURCHASE: "Purchase", PURCHASE_RETURN: "Return", PAYMENT: "Payment", PURCHASE_VOID: "Purchase void", PAYMENT_VOID: "Payment void",
};

function Statement({ id }: { id: string }) {
  const searchParams = useSearchParams();
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const params = new URLSearchParams(searchParams.toString());
  params.delete("autoprint");
  const qs = params.toString();
  const autoprint = searchParams.get("autoprint") === "1";
  const printed = useRef(false);

  useEffect(() => {
    Promise.all([
      fetch(`/api/suppliers/${id}/ledger?${qs}`).then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load ledger");
        return j;
      }),
      fetch("/api/settings").then((r) => r.json()),
    ])
      .then(([l, s]) => { setLedger(l); setSettings(s); })
      .catch((e) => setError(e.message));
  }, [id, qs]);

  // Opened from a "Print ledger" button (?autoprint=1): open the print dialog once the statement is shown.
  useEffect(() => {
    if (!autoprint || printed.current || !ledger || !settings) return;
    printed.current = true;
    const t = setTimeout(() => window.print(), 400);
    return () => clearTimeout(t);
  }, [autoprint, ledger, settings]);

  if (error) return <section><p className="notice error">{error}</p></section>;
  if (!ledger || !settings) return <section><p>Loading…</p></section>;

  const period = ledger.from || ledger.to
    ? `${ledger.from ? formatDual(ledger.from) : "start"} – ${ledger.to ? formatDual(ledger.to) : "today"}`
    : "All transactions";

  return (
    <section className="invoiceWrap" style={{ maxWidth: 900 }}>
      <div className="noprint invoiceToolbar">
        <Link href={`/suppliers/${id}`} className="ghost" style={{ padding: "9px 14px", borderRadius: 8, textDecoration: "none" }}>← Supplier</Link>
        <button onClick={() => window.print()}>🖨️ Print</button>
      </div>
      <div className="invoice">
        <header className="invoiceHead">
          <div>
            {settings.logoUrl && <img className="invoiceLogo" src={settings.logoUrl} alt={settings.name} />}
            <h1>{settings.name}</h1>
            {settings.address && <p>{settings.address}</p>}
            {settings.phone && <p>Tel: {settings.phone}</p>}
            {settings.panVat && <p>PAN/VAT: {settings.panVat}</p>}
          </div>
          <div className="invoiceMeta">
            <h2>Supplier Statement</h2>
            <p><b>Supplier:</b> {ledger.supplier.name}</p>
            {ledger.supplier.company && <p>{ledger.supplier.company}</p>}
            <p><b>Period:</b> {period}</p>
            <p><b>Printed:</b> {new Date().toLocaleString()}</p>
          </div>
        </header>
        <table>
          <thead>
            <tr><th>Date</th><th>Type</th><th>Reference</th><th style={{ minWidth: 220 }}>Details</th><th style={{ textAlign: "right" }}>Debit</th><th style={{ textAlign: "right" }}>Credit</th><th style={{ textAlign: "right" }}>Balance</th></tr>
          </thead>
          <tbody>
            {ledger.from && (
              <tr><td colSpan={6}><i>Balance brought forward</i></td><td style={{ textAlign: "right" }}>{bal(ledger.broughtForward)}</td></tr>
            )}
            {ledger.entries.map((e, i) => (
              <tr key={i}>
                <td style={{ whiteSpace: "nowrap" }}>{formatDual(e.date)}</td>
                <td>{typeLabel[e.type] ?? e.type}</td>
                <td>{e.reference}</td>
                <td style={{ whiteSpace: "normal", minWidth: 220 }}>{e.description}{e.transactionRef ? ` (${e.transactionRef})` : ""}</td>
                <td style={{ textAlign: "right" }}>{e.debit ? fmt(e.debit) : ""}</td>
                <td style={{ textAlign: "right" }}>{e.credit ? fmt(e.credit) : ""}</td>
                <td style={{ textAlign: "right" }}>{bal(e.balance)}</td>
              </tr>
            ))}
            {!ledger.entries.length && <tr><td colSpan={7}>No entries in this period.</td></tr>}
          </tbody>
        </table>
        <div className="invoiceTotals" style={{ maxWidth: 340 }}>
          <p>Total debit: Rs. {fmt(ledger.totals.debit)}</p>
          <p>Total credit: Rs. {fmt(ledger.totals.credit)}</p>
          <h2>{ledger.closingBalance < 0 ? `Advance held: Rs. ${fmt(-ledger.closingBalance)}` : `Balance due: Rs. ${fmt(ledger.closingBalance)}`}</h2>
        </div>
        <p className="invoiceFooter">Debit = purchases (amount owed to supplier) · Credit = payments and returns · Due = owed to the supplier · Advance = paid in advance to the supplier.</p>
      </div>
    </section>
  );
}

export default function SupplierLedgerPrint({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  return (
    <Suspense fallback={<section><p>Loading…</p></section>}>
      <Statement id={id} />
    </Suspense>
  );
}
