"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { nepalDateTime } from "@/lib/nepal-time";

// Stock Ledger: every stock movement of one medicine (purchases, sales, returns,
// purchase returns, adjustments, damage, expiry) with running stock. Quantities only.
// The page prints itself: controls are hidden on paper (.noprint + scoped print rules).

type Med = { id: number; name: string; sku?: string | null; batches?: { quantity: number }[] };
type Entry = { id: number; date: string; type: string; typeLabel: string; reference: string; batchNumber: string; party: string; user: string; quantityIn: number; quantityOut: number; balance: number };
type Ledger = {
  medicine: { id: number; name: string; genericName?: string | null; sku?: string | null; strength?: string | null; unit?: string | null; isActive: boolean };
  from: string | null; to: string | null; broughtForward: number; entries: Entry[]; totals: { in: number; out: number };
  closingStock: number; currentStock: number; unrecordedDifference: number;
};
type Settings = { name: string; address?: string; phone?: string; panVat?: string; logoUrl?: string };

const day = (iso: string) => nepalDateTime(iso).replace(/,.*$/, "");

function StockLedgerView() {
  const router = useRouter();
  const sp = useSearchParams();
  const medicineId = Number(sp.get("medicine") ?? 0) || 0;
  const autoprint = sp.get("autoprint") === "1";
  const [range, setRange] = useState({ from: sp.get("from") ?? "", to: sp.get("to") ?? "" });
  const [search, setSearch] = useState("");
  const [meds, setMeds] = useState<Med[]>([]);
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [error, setError] = useState("");
  const [printedAt, setPrintedAt] = useState("");
  const printed = useRef(false);

  useEffect(() => {
    fetch("/api/settings").then((r) => (r.ok ? r.json() : null)).then(setSettings).catch(() => {});
    setPrintedAt(nepalDateTime(new Date()));
  }, []);
  useEffect(() => {
    const t = setTimeout(() => {
      fetch("/api/medicines?q=" + encodeURIComponent(search))
        .then((r) => (r.ok ? r.json() : []))
        .then((rows: Med[]) => setMeds(Array.isArray(rows) ? rows.slice(0, 100) : []))
        .catch(() => setMeds([]));
    }, 200);
    return () => clearTimeout(t);
  }, [search]);

  const query = useCallback((r = range) => {
    const p = new URLSearchParams();
    if (r.from) p.set("from", r.from);
    if (r.to) p.set("to", r.to);
    return p.toString();
  }, [range]);

  useEffect(() => {
    if (!medicineId) { setLedger(null); return; }
    setError("");
    let stale = false; // a newer request (filters changed) supersedes this one
    fetch(`/api/stock/ledger?medicineId=${medicineId}${query() ? "&" + query() : ""}`)
      .then(async (r) => {
        const j = await r.json();
        if (stale) return;
        if (!r.ok) throw new Error(j.error ?? "Could not load the stock ledger");
        setLedger(j);
      })
      .catch((e) => { if (!stale) { setLedger(null); setError(e.message); } });
    return () => { stale = true; };
  }, [medicineId, query]);

  // Opened with ?autoprint=1 (the "Print ledger" buttons): print once the ledger is shown.
  useEffect(() => {
    if (!autoprint || printed.current || !ledger || !settings) return;
    printed.current = true;
    const t = setTimeout(() => window.print(), 400);
    return () => clearTimeout(t);
  }, [autoprint, ledger, settings]);

  const go = (id: number, r = range) => {
    const q = query(r);
    router.replace(`/stock/ledger?medicine=${id}${q ? "&" + q : ""}`);
  };
  const apply = (r: typeof range) => { setRange(r); if (medicineId) go(medicineId, r); };
  const q = query();
  const m = ledger?.medicine;
  const period = range.from || range.to ? `${range.from || "beginning"} to ${range.to || "today"}` : "All movements";

  return (
    <section className="stockLedger">
      <style>{`
        .stockLedger table td, .stockLedger table th { white-space: normal; }
        .stockLedger .num { text-align: right; white-space: nowrap; }
        .stockLedger .printOnly { display: none; }
        @media print {
          .subBanner, .appFooter, .stockLedger .noprint { display: none !important; }
          .stockLedger .printOnly { display: flex; }
          .stockLedger .panel { border: none; box-shadow: none; padding: 0; }
          .stockLedger table { width: 100%; font-size: 11px; }
          .stockLedger table td, .stockLedger table th { padding: 4px 6px; }
        }
      `}</style>
      <h1 className="noprint">Stock Ledger</h1>
      <p className="muted noprint" style={{ marginTop: -6 }}>Every stock movement of a medicine with running stock: purchases, sales, returns, purchase returns, adjustments, damaged and expired.</p>

      <div className="panel noprint">
        <div className="toolbar">
          <label style={{ flex: "1 1 240px" }}>
            Find medicine
            <input placeholder="Search by name or SKU" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: "100%" }} />
          </label>
          <label>
            Medicine
            <select data-testid="stock-ledger-medicine" value={medicineId || ""} onChange={(e) => e.target.value && go(Number(e.target.value))}>
              <option value="">— Select a medicine —</option>
              {medicineId > 0 && m && !meds.some((x) => x.id === medicineId) && <option value={medicineId}>{m.name}</option>}
              {meds.map((x) => (
                <option key={x.id} value={x.id}>{x.name}{x.sku ? ` (${x.sku})` : ""}</option>
              ))}
            </select>
          </label>
          {medicineId > 0 && (
            <>
              <label>From <input type="date" value={range.from} onChange={(e) => apply({ ...range, from: e.target.value })} /></label>
              <label>To <input type="date" value={range.to} onChange={(e) => apply({ ...range, to: e.target.value })} /></label>
              <button className="ghost" onClick={() => apply({ from: "", to: "" })}>Reset dates</button>
              <button className="ghost" onClick={() => window.print()} data-testid="stock-print">🖨️ Print ledger</button>
              <a className="ghost" href={`/api/stock/ledger?medicineId=${medicineId}${q ? "&" + q : ""}&format=csv`}>⬇️ Export CSV</a>
            </>
          )}
        </div>
        {!medicineId && (
          <table>
            <thead><tr><th>Medicine</th><th>SKU</th><th className="num">Stock</th><th></th></tr></thead>
            <tbody>
              {meds.map((x) => (
                <tr key={x.id}>
                  <td>{x.name}</td><td>{x.sku || "—"}</td>
                  <td className="num">{(x.batches ?? []).reduce((s, b) => s + b.quantity, 0)}</td>
                  <td><button className="ghost" onClick={() => go(x.id)}>View ledger</button></td>
                </tr>
              ))}
              {!meds.length && <tr><td colSpan={4}>No medicines found.</td></tr>}
            </tbody>
          </table>
        )}
      </div>

      {error && <p className="notice error">{error}</p>}

      {ledger && m && (
        <div className="panel" data-testid="stock-ledger">
          <header className="invoiceHead printOnly" style={{ justifyContent: "space-between" }}>
            <div>
              <h1>{settings?.name ?? ""}</h1>
              {settings?.address && <p>{settings.address}</p>}
              {settings?.phone && <p>Tel: {settings.phone}</p>}
              {settings?.panVat && <p>PAN/VAT: {settings.panVat}</p>}
            </div>
            <div className="invoiceMeta" style={{ textAlign: "right" }}>
              <h2>Stock Ledger</h2>
              <p><b>Period:</b> {period}</p>
              <p><b>Printed:</b> {printedAt}</p>
            </div>
          </header>
          <h2 style={{ margin: "0 0 4px" }}>{m.name}{m.strength ? ` ${m.strength}` : ""} {!m.isActive && <span className="badge warn">Archived</span>}</h2>
          <p className="muted" style={{ margin: 0 }}>{[m.genericName && `Generic: ${m.genericName}`, m.sku && `SKU: ${m.sku}`, m.unit && `Unit: ${m.unit}`].filter(Boolean).join(" · ")}</p>
          <div className="cards seven" style={{ marginTop: 12 }}>
            <div className="card"><small>{range.from ? "Brought forward" : "Opening"}</small><strong>{ledger.broughtForward}</strong></div>
            <div className="card"><small>Total in</small><strong>{ledger.totals.in}</strong></div>
            <div className="card"><small>Total out</small><strong>{ledger.totals.out}</strong></div>
            <div className="card"><small>Closing stock</small><strong data-testid="stock-closing">{ledger.closingStock}</strong></div>
            <div className="card"><small>Stock now (batches)</small><strong data-testid="stock-current">{ledger.currentStock}</strong></div>
          </div>
          {ledger.unrecordedDifference !== 0 && (
            <p className="notice warn">
              {Math.abs(ledger.unrecordedDifference)} unit(s) on the batches are not explained by recorded movements (older stock entered before movements were recorded). Nothing was changed.
            </p>
          )}
          <table style={{ marginTop: 12 }}>
            <thead>
              <tr><th>Date</th><th>Reference</th><th>Type</th><th>Batch</th><th>Supplier / Customer</th><th>User</th><th className="num">In</th><th className="num">Out</th><th className="num">Running stock</th></tr>
            </thead>
            <tbody>
              <tr><td colSpan={8}><i>{range.from ? `Brought forward (before ${range.from})` : "Opening"}</i></td><td className="num">{ledger.broughtForward}</td></tr>
              {ledger.entries.map((e) => (
                <tr key={e.id}>
                  <td>{day(e.date)}</td><td>{e.reference || "—"}</td><td>{e.typeLabel}</td><td>{e.batchNumber}</td><td>{e.party || "—"}</td><td>{e.user || "—"}</td>
                  <td className="num">{e.quantityIn || ""}</td><td className="num">{e.quantityOut || ""}</td><td className="num">{e.balance}</td>
                </tr>
              ))}
              {!ledger.entries.length && <tr><td colSpan={9}>No stock movements in this period.</td></tr>}
              <tr>
                <td colSpan={6}><b>Totals and closing stock</b></td>
                <td className="num"><b>{ledger.totals.in}</b></td><td className="num"><b>{ledger.totals.out}</b></td><td className="num"><b>{ledger.closingStock}</b></td>
              </tr>
            </tbody>
          </table>
          <p className="noprint" style={{ marginTop: 10 }}><Link href={`/medicines/${m.id}`}>Open medicine details →</Link></p>
        </div>
      )}
    </section>
  );
}

export default function StockLedgerPage() {
  return (
    <Suspense fallback={<section><p>Loading…</p></section>}>
      <StockLedgerView />
    </Suspense>
  );
}
