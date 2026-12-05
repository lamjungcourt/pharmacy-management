"use client";
import { Suspense, useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { nepalDateTime } from "@/lib/nepal-time";

// Customer Ledger: a statement of what each customer owes, derived from credit sales,
// payments, returns and authorised adjustments. Follows the Supplier Ledger layout.

type Customer = { id: number; name: string; phone?: string | null; email?: string | null; address?: string | null; dueAmount: number; isActive?: boolean };
type Entry = {
  date: string; type: string; reference: string; description: string; debit: number; credit: number; balance: number;
  link: { kind: string; id: number; saleId?: number }; invoiceNo?: string | null; method?: string | null; notes?: string | null; recordedBy?: string | null;
  refundable?: number; excessIgnored?: boolean;
};
type Invoice = { saleId: number; invoiceNo: string; date: string; invoiceAmount: number; paidAtCounter: number; creditAmount: number; paidLater: number; returned: number; outstanding: number };
type Ledger = {
  customer: { id: number; name: string; phone?: string | null; email?: string | null; address?: string | null; panVat?: string | null; isActive: boolean; openingBalance: number };
  from: string | null; to: string | null; broughtForward: number; entries: Entry[]; totals: { debit: number; credit: number };
  closingBalance: number; currentBalance: number; recordedBalance: number; reconciled: boolean; invoices: Invoice[];
};

const TYPES: [string, string][] = [
  ["", "All transaction types"],
  ["OPENING", "Opening balance"],
  ["CREDIT_SALE", "Credit sale"],
  ["PAYMENT", "Payment received"],
  ["RETURN", "Sales return"],
  ["ADJUSTMENT_DEBIT", "Adjustment (debit)"],
  ["ADJUSTMENT_CREDIT", "Adjustment (credit)"],
];
const typeLabel = Object.fromEntries(TYPES);
const rs = (n: number) => `Rs. ${n.toFixed(2)}`;
const day = (iso: string) => nepalDateTime(iso).replace(/,.*$/, "");
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;

function BalanceText({ value }: { value: number }) {
  if (value > 0.004) return <span className="money-due">{rs(value)} receivable</span>;
  if (value < -0.004) return <span className="money-advance">{rs(-value)} credit</span>;
  return <span>Rs. 0.00</span>;
}

function CustomerLedgerView() {
  const router = useRouter();
  const sp = useSearchParams();
  const customerId = Number(sp.get("customer") ?? 0) || 0;
  const [filters, setFilters] = useState({ from: sp.get("from") ?? "", to: sp.get("to") ?? "", type: sp.get("type") ?? "", q: sp.get("q") ?? "" });
  const [search, setSearch] = useState("");
  const [found, setFound] = useState<Customer[]>([]);
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [admin, setAdmin] = useState(false);
  const [adj, setAdj] = useState({ open: false, type: "DEBIT", amount: "", reason: "", adjustmentDate: "", key: "", saving: false });

  useEffect(() => {
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((m) => setAdmin(m?.role === "PHARMACY_ADMIN")).catch(() => {});
  }, []);

  // Customer search (name or phone), this pharmacy only — the API is tenant-scoped.
  useEffect(() => {
    const t = setTimeout(() => {
      fetch("/api/customers?includeInactive=1&q=" + encodeURIComponent(search))
        .then((r) => (r.ok ? r.json() : []))
        .then((rows: Customer[]) => setFound(Array.isArray(rows) ? rows.slice(0, 50) : []))
        .catch(() => setFound([]));
    }, 200);
    return () => clearTimeout(t);
  }, [search]);

  const query = useCallback(
    (f = filters) => {
      const p = new URLSearchParams();
      if (f.from) p.set("from", f.from);
      if (f.to) p.set("to", f.to);
      if (f.type) p.set("type", f.type);
      if (f.q.trim()) p.set("q", f.q.trim());
      return p.toString();
    },
    [filters]
  );

  // Only the newest request may update the screen: when filters change quickly, an older
  // (slower) response must not overwrite the newer one.
  const latestReq = useRef(0);
  const load = useCallback(() => {
    if (!customerId) { setLedger(null); return; }
    setError("");
    const reqNo = ++latestReq.current;
    fetch(`/api/customers/${customerId}/ledger?${query()}`)
      .then(async (r) => {
        const j = await r.json();
        if (reqNo !== latestReq.current) return;
        if (!r.ok) throw new Error(j.error ?? "Could not load the ledger");
        setLedger(j);
      })
      .catch((e) => { if (reqNo !== latestReq.current) return; setLedger(null); setError(e.message); });
  }, [customerId, query]);
  useEffect(() => { load(); }, [load]);

  // Keep the URL in step so the statement can be bookmarked or reopened.
  const pushUrl = (id: number, f = filters) => {
    const q = query(f);
    router.replace(`/customers/ledger?customer=${id}${q ? "&" + q : ""}`);
  };
  const choose = (id: number) => { setMsg(""); pushUrl(id); };
  const apply = (f: typeof filters) => { setFilters(f); if (customerId) pushUrl(customerId, f); };
  const reset = () => apply({ from: "", to: "", type: "", q: "" });

  async function saveAdjustment(e: React.FormEvent) {
    e.preventDefault();
    if (adj.saving) return;
    setAdj({ ...adj, saving: true });
    const r = await fetch(`/api/customers/${customerId}/adjustments`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: adj.type, amount: adj.amount, reason: adj.reason, adjustmentDate: adj.adjustmentDate || null, idempotencyKey: adj.key }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      setAdj({ ...adj, saving: false });
      setMsg("❌ " + (j.error ?? "Could not save the adjustment"));
      return;
    }
    setAdj({ open: false, type: "DEBIT", amount: "", reason: "", adjustmentDate: "", key: "", saving: false });
    setMsg(`✅ Adjustment ${j.adjustment?.id ? "CADJ-" + String(j.adjustment.id).padStart(5, "0") : ""} saved`);
    load();
  }

  const q = query();
  const c = ledger?.customer;
  return (
    <section>
      <h1>Customer Ledger</h1>
      <p className="muted" style={{ marginTop: -6 }}>
        Statement of what a customer owes: credit sales (unpaid part only), payments received, sales returns and authorised adjustments. Amounts in NPR.
      </p>

      <div className="panel">
        <div className="toolbar">
          <label style={{ flex: "1 1 260px" }}>
            Find customer
            <input placeholder="Search by name or phone" value={search} onChange={(e) => setSearch(e.target.value)} style={{ width: "100%" }} />
          </label>
          <label>
            Customer
            <select data-testid="ledger-customer" value={customerId || ""} onChange={(e) => e.target.value && choose(Number(e.target.value))}>
              <option value="">— Select a customer —</option>
              {customerId > 0 && c && !found.some((x) => x.id === customerId) && <option value={customerId}>{c.name} (#{customerId})</option>}
              {found.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name} (#{x.id}){x.phone ? ` · ${x.phone}` : ""} · due Rs. {x.dueAmount.toFixed(2)}{x.isActive === false ? " · archived" : ""}
                </option>
              ))}
            </select>
          </label>
        </div>
        {!customerId && (
          <table>
            <thead><tr><th>ID</th><th>Name</th><th>Phone</th><th style={{ textAlign: "right" }}>Outstanding</th><th></th></tr></thead>
            <tbody>
              {found.map((x) => (
                <tr key={x.id}>
                  <td>#{x.id}</td><td>{x.name}{x.isActive === false && <span className="muted"> (archived)</span>}</td><td>{x.phone || "—"}</td>
                  <td style={{ textAlign: "right" }}><BalanceText value={x.dueAmount} /></td>
                  <td><button className="ghost" onClick={() => choose(x.id)}>View ledger</button></td>
                </tr>
              ))}
              {!found.length && <tr><td colSpan={5}>No customers found.</td></tr>}
            </tbody>
          </table>
        )}
      </div>

      {error && <p className="notice error">{error}</p>}
      {msg && <p className="notice">{msg}</p>}

      {ledger && c && (
        <>
          <div className="panel" data-testid="ledger-customer-card">
            <h2 style={{ margin: "0 0 4px" }}>{c.name} <span className="muted">Customer #{c.id}{!c.isActive ? " · archived" : ""}</span></h2>
            <p className="muted" style={{ margin: 0 }}>
              {[c.phone && `Phone: ${c.phone}`, c.email && `Email: ${c.email}`, c.address && `Address: ${c.address}`, c.panVat && `PAN/VAT: ${c.panVat}`].filter(Boolean).join(" · ") || "No contact details"}
            </p>
            <div className="cards seven" style={{ marginTop: 12 }}>
              <div className="card"><small>Opening balance</small><strong><BalanceText value={c.openingBalance} /></strong></div>
              <div className="card"><small>Current outstanding</small><strong data-testid="ledger-current"><BalanceText value={ledger.currentBalance} /></strong></div>
              <div className="card"><small>{ledger.from ? "Brought forward" : "Period start"}</small><strong><BalanceText value={ledger.broughtForward} /></strong></div>
              <div className="card"><small>Period debit</small><strong>{rs(ledger.totals.debit)}</strong></div>
              <div className="card"><small>Period credit</small><strong>{rs(ledger.totals.credit)}</strong></div>
              <div className="card"><small>Closing balance</small><strong data-testid="ledger-closing"><BalanceText value={ledger.closingBalance} /></strong></div>
            </div>
            {!ledger.reconciled && (
              <p className="notice warn" data-testid="ledger-reconcile-warning">
                The balance stored on the customer record ({rs(ledger.recordedBalance)}) differs from the balance calculated from the transactions ({rs(ledger.currentBalance)}).
                This usually comes from older returns or overpayments recorded before this ledger existed. Nothing was changed; review and, if needed, record an adjustment.
              </p>
            )}
          </div>

          <div className="panel">
            <div className="toolbar">
              <label>From <input type="date" value={filters.from} onChange={(e) => apply({ ...filters, from: e.target.value })} /></label>
              <label>To <input type="date" value={filters.to} onChange={(e) => apply({ ...filters, to: e.target.value })} /></label>
              <label>
                Transaction type
                <select value={filters.type} onChange={(e) => apply({ ...filters, type: e.target.value })}>
                  {TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </label>
              <label>Reference <input placeholder="Invoice / payment no." value={filters.q} onChange={(e) => apply({ ...filters, q: e.target.value })} /></label>
              <button className="ghost" onClick={reset}>Reset filters</button>
              <Link className="ghost" href={`/customers/ledger/print?customer=${customerId}${q ? "&" + q : ""}&autoprint=1`} target="_blank" data-testid="print-ledger">🖨️ Print ledger</Link>
              <a className="ghost" href={`/api/customers/${customerId}/ledger?${q}${q ? "&" : ""}format=csv`}>⬇️ Export CSV</a>
              {admin && <button className="ghost" onClick={() => setAdj({ ...adj, open: !adj.open, key: adj.key || newKey() })}>± Adjustment</button>}
            </div>
            {(filters.type || filters.q) && <p className="muted">Filtered view: hidden rows still count in the running balance.</p>}

            {admin && adj.open && (
              <form className="grid" onSubmit={saveAdjustment} style={{ marginBottom: 12 }} data-testid="adjustment-form">
                <select value={adj.type} onChange={(e) => setAdj({ ...adj, type: e.target.value })}>
                  <option value="DEBIT">Debit — increases what the customer owes</option>
                  <option value="CREDIT">Credit — reduces what the customer owes</option>
                </select>
                <input required inputMode="decimal" placeholder="Amount (Rs.)" value={adj.amount} onChange={(e) => setAdj({ ...adj, amount: e.target.value })} />
                <input type="date" value={adj.adjustmentDate} onChange={(e) => setAdj({ ...adj, adjustmentDate: e.target.value })} title="Leave empty for today" />
                <input required minLength={3} maxLength={300} placeholder="Reason (required)" value={adj.reason} onChange={(e) => setAdj({ ...adj, reason: e.target.value })} />
                <button disabled={adj.saving}>{adj.saving ? "Saving…" : "Save adjustment"}</button>
              </form>
            )}

            <table data-testid="ledger-table">
              <thead>
                <tr>
                  <th>Date</th><th>Reference</th><th>Transaction Type</th><th style={{ minWidth: 220 }}>Details</th>
                  <th style={{ textAlign: "right" }}>Debit (NPR)</th><th style={{ textAlign: "right" }}>Credit (NPR)</th><th style={{ textAlign: "right" }}>Running Balance (NPR)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td colSpan={6}><i>{ledger.from ? `Balance brought forward (before ${filters.from})` : "Opening position"}</i></td>
                  <td style={{ textAlign: "right" }}><BalanceText value={ledger.broughtForward} /></td>
                </tr>
                {ledger.entries.map((e, i) => (
                  <tr key={i}>
                    <td>{day(e.date)}</td>
                    <td>{e.link.saleId && e.type === "CREDIT_SALE" ? <Link href={`/billing/print/${e.link.saleId}`}>{e.reference}</Link> : e.reference}</td>
                    <td>{typeLabel[e.type] ?? e.type}</td>
                    <td style={{ whiteSpace: "normal" }}>
                      {e.description}
                      {e.type === "RETURN" && e.link.saleId && <> · <Link href={`/billing/print/${e.link.saleId}`}>{e.invoiceNo}</Link></>}
                      {e.type === "PAYMENT" && <span className="muted"> · Method: {e.method ?? "Not recorded"}</span>}
                      {e.type === "PAYMENT" && e.invoiceNo && <span className="muted"> · Invoice {e.invoiceNo}</span>}
                      {e.notes && e.type === "PAYMENT" && <span className="muted"> · {e.notes}</span>}
                      {e.recordedBy && <span className="muted"> · {e.recordedBy}</span>}
                      {!!e.refundable && e.refundable > 0 && <span className="muted"> · Rs. {e.refundable.toFixed(2)} refundable to customer (not a ledger credit)</span>}
                      {e.excessIgnored && <span className="badge warn" style={{ marginLeft: 6 }}>part exceeds quantity sold — ignored</span>}
                    </td>
                    <td style={{ textAlign: "right" }}>{e.debit ? e.debit.toFixed(2) : ""}</td>
                    <td style={{ textAlign: "right" }}>{e.credit ? e.credit.toFixed(2) : ""}</td>
                    <td style={{ textAlign: "right" }}><BalanceText value={e.balance} /></td>
                  </tr>
                ))}
                {!ledger.entries.length && <tr><td colSpan={7}>No transactions in this period.</td></tr>}
                <tr>
                  <td colSpan={4}><b>Totals and closing balance</b></td>
                  <td style={{ textAlign: "right" }}><b>{ledger.totals.debit.toFixed(2)}</b></td>
                  <td style={{ textAlign: "right" }}><b>{ledger.totals.credit.toFixed(2)}</b></td>
                  <td style={{ textAlign: "right" }}><b><BalanceText value={ledger.closingBalance} /></b></td>
                </tr>
              </tbody>
            </table>
          </div>

          <div className="panel">
            <h3 style={{ marginTop: 0 }}>Credit invoices</h3>
            <p className="muted" style={{ marginTop: -6 }}>Payments settle the oldest dues first. Fully paid cash sales are not receivables and are not listed.</p>
            <table data-testid="ledger-invoices">
              <thead>
                <tr>
                  <th>Date</th><th>Invoice</th><th style={{ textAlign: "right" }}>Invoice amount</th><th style={{ textAlign: "right" }}>Paid at counter</th>
                  <th style={{ textAlign: "right" }}>Paid later</th><th style={{ textAlign: "right" }}>Returned</th><th style={{ textAlign: "right" }}>Outstanding</th>
                </tr>
              </thead>
              <tbody>
                {ledger.invoices.map((v) => (
                  <tr key={v.saleId}>
                    <td>{day(v.date)}</td>
                    <td><Link href={`/billing/print/${v.saleId}`}>{v.invoiceNo}</Link></td>
                    <td style={{ textAlign: "right" }}>{v.invoiceAmount.toFixed(2)}</td>
                    <td style={{ textAlign: "right" }}>{v.paidAtCounter.toFixed(2)}</td>
                    <td style={{ textAlign: "right" }}>{v.paidLater.toFixed(2)}</td>
                    <td style={{ textAlign: "right" }}>{v.returned.toFixed(2)}</td>
                    <td style={{ textAlign: "right" }}>{v.outstanding > 0 ? <span className="money-due">{v.outstanding.toFixed(2)}</span> : <span className="badge ok">Settled</span>}</td>
                  </tr>
                ))}
                {!ledger.invoices.length && <tr><td colSpan={7}>No credit invoices.</td></tr>}
              </tbody>
            </table>
          </div>
        </>
      )}
    </section>
  );
}

export default function CustomerLedgerPage() {
  return (
    <Suspense fallback={<section><p>Loading…</p></section>}>
      <CustomerLedgerView />
    </Suspense>
  );
}
