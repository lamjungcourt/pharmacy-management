"use client";
import { useCallback, useEffect, useState, use } from "react";
import Link from "next/link";
import SupplierPaymentModal, { type PaymentResult } from "@/components/SupplierPaymentModal";
import ConfirmReasonDialog from "@/components/ConfirmReasonDialog";
import PartyEditModal from "@/components/PartyEditModal";
import { useCanEdit } from "@/components/useCanEdit";
import { formatDual } from "@/lib/nepali-date";

const rs = (n: number) => `Rs. ${n.toFixed(2)}`;
const purchaseRef = (p: { id: number; invoiceNo?: string | null }) => p.invoiceNo || `PUR-${String(p.id).padStart(6, "0")}`;
const methodLabel: Record<string, string> = { CASH: "Cash", BANK: "Bank", CHEQUE: "Cheque", WALLET: "Wallet", CARD: "Card" };
type Tab = "overview" | "purchases" | "payments" | "returns" | "ledger";

type LedgerEntry = { date: string; type: string; reference: string; description: string; debit: number; credit: number; balance: number; method?: string | null; transactionRef?: string | null; recordedBy?: string | null; link: { kind: string; id: number } };
type Ledger = { broughtForward: number; entries: LedgerEntry[]; totals: { debit: number; credit: number }; closingBalance: number; payable: number; advance: number };

function BalanceText({ value }: { value: number }) {
  if (value > 0) return <span className="money-due">{rs(value)} due</span>;
  if (value < 0) return <span className="money-advance">{rs(-value)} advance</span>;
  return <span>Rs. 0.00</span>;
}

export default function SupplierDetail({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [tab, setTab] = useState<Tab>("overview");
  const [filters, setFilters] = useState({ invoiceNo: "", from: "", to: "" });
  const [ledgerRange, setLedgerRange] = useState({ from: "", to: "" });
  const [ledger, setLedger] = useState<Ledger | null>(null);
  const [paying, setPaying] = useState(false);
  const [editing, setEditing] = useState(false);
  const canEdit = useCanEdit("suppliers");
  const [voiding, setVoiding] = useState<{ id: number; paymentNo: string; amount: number } | null>(null);
  const [lastReceipt, setLastReceipt] = useState<{ id: number; no: string } | null>(null);
  const [paymentQuery, setPaymentQuery] = useState("");

  const load = useCallback(() => {
    const qs = new URLSearchParams();
    if (filters.invoiceNo) qs.set("invoiceNo", filters.invoiceNo);
    if (filters.from) qs.set("from", filters.from);
    if (filters.to) qs.set("to", filters.to);
    fetch(`/api/suppliers/${id}?${qs}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load supplier");
        return j;
      })
      .then(setData)
      .catch((e) => setError(e.message));
  }, [id, filters]);

  const ledgerQuery = useCallback(() => {
    const qs = new URLSearchParams();
    if (ledgerRange.from) qs.set("from", ledgerRange.from);
    if (ledgerRange.to) qs.set("to", ledgerRange.to);
    return qs.toString();
  }, [ledgerRange]);

  const loadLedger = useCallback(() => {
    fetch(`/api/suppliers/${id}/ledger?${ledgerQuery()}`)
      .then(async (r) => {
        const j = await r.json();
        if (!r.ok) throw new Error(j.error ?? "Could not load ledger");
        setLedger(j);
      })
      .catch((e) => setMsg(e.message));
  }, [id, ledgerQuery]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => { if (tab === "ledger") loadLedger(); }, [tab, loadLedger]);

  const refreshAll = () => {
    load();
    if (tab === "ledger") loadLedger();
  };

  if (error) return <section><p className="notice error">{error}</p></section>;
  if (!data) return <section><p>Loading…</p></section>;

  const { supplier, purchases, payments, returns, summary } = data;

  function paid(r: PaymentResult) {
    setPaying(false);
    setLastReceipt({ id: r.payment.id, no: r.payment.paymentNo ?? `#${r.payment.id}` });
    setMsg(
      `✅ ${r.payment.paymentNo}: ${rs(r.payment.amount)} recorded.` +
        (r.advanceFromThisPayment > 0 ? ` ${rs(r.advanceFromThisPayment)} kept as supplier advance (applied automatically to future purchases).` : "")
    );
    refreshAll();
  }

  async function voidPayment(reason: string) {
    if (!voiding) return;
    const r = await fetch(`/api/supplier-payments/${voiding.id}/void`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason }),
    });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error ?? "Could not void payment");
    setLastReceipt(null);
    setMsg(`Payment ${voiding.paymentNo} voided. Its receipt number stays on record and is never reused.`);
    setVoiding(null);
    refreshAll();
  }

  return (
    <section>
      <p><Link href="/suppliers">← Suppliers</Link></p>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <h1 style={{ margin: 0 }}>
          {supplier.name} {!supplier.isActive && <span className="badge warn" style={{ verticalAlign: "middle" }}>Archived</span>}
        </h1>
        <div className="formActions" style={{ marginTop: 0 }}>
          <button onClick={() => setPaying(true)}>💵 Record payment</button>
          {canEdit && <button className="ghost" onClick={() => setEditing(true)} data-testid="edit-supplier">✏️ Edit details</button>}
          <a href={`/suppliers/${supplier.id}/ledger/print?autoprint=1`} target="_blank" rel="noreferrer" className="ghost" style={{ padding: "10px 14px", borderRadius: 8, textDecoration: "none" }}>🖨️ Print ledger</a>
          {supplier.isActive && (
            <Link href={`/purchases?supplierId=${supplier.id}`} className="ghost" style={{ padding: "10px 14px", borderRadius: 8, textDecoration: "none" }}>🛒 New purchase</Link>
          )}
        </div>
      </div>
      <p style={{ margin: "8px 0 0" }}>Current balance: <b><BalanceText value={summary.balance} /></b></p>

      <div className="cards seven" style={{ marginTop: 16 }}>
        <div className="card"><small>Opening balance</small><strong>{rs(summary.openingBalance)}</strong></div>
        <div className="card"><small>Purchases</small><strong>{rs(summary.totalPurchased)}</strong></div>
        <div className="card"><small>Returns</small><strong>{rs(summary.totalReturned)}</strong></div>
        <div className="card"><small>Payments</small><strong>{rs(summary.totalPaid)}</strong></div>
        <div className="card"><small>Outstanding due</small><strong className={summary.payable > 0 ? "money-due" : ""}>{rs(summary.payable)}</strong></div>
        <div className="card"><small>Supplier advance</small><strong className={summary.advance > 0 ? "money-advance" : ""}>{rs(summary.advance)}</strong></div>
        <div className="card"><small>Net balance</small><strong><BalanceText value={summary.balance} /></strong></div>
      </div>
      {msg && (
        <p className="notice">
          {msg}
          {lastReceipt && <> <Link href={`/suppliers/payments/${lastReceipt.id}`}>🖨️ Print receipt {lastReceipt.no}</Link></>}
        </p>
      )}

      <div className="tabs" role="tablist">
        {(["overview", "purchases", "payments", "returns", "ledger"] as Tab[]).map((t) => (
          <button key={t} role="tab" aria-selected={tab === t} className={`tab${tab === t ? " active" : ""}`} onClick={() => setTab(t)}>
            {t === "overview" ? "Overview" : t === "purchases" ? `Purchases (${purchases.length})` : t === "payments" ? `Payments (${payments.length})` : t === "returns" ? `Returns (${returns.length})` : "Ledger"}
          </button>
        ))}
      </div>

      {tab === "overview" && (
        <div className="panel">
          <div className="grid" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
            <p><b>Company:</b> {supplier.company || "—"}</p>
            <p><b>Contact person:</b> {supplier.contactPerson || "—"}</p>
            <p><b>Phone:</b> {supplier.phone || "—"}</p>
            <p><b>Email:</b> {supplier.email || "—"}</p>
            <p><b>Address:</b> {supplier.address || "—"}</p>
            <p><b>Payment terms:</b> {supplier.paymentTerms || "—"}</p>
            <p><b>PAN:</b> {supplier.pan || supplier.panVat || "—"}</p>
            <p><b>VAT No:</b> {supplier.vatNo || "—"}</p>
            <p><b>Registration No:</b> {supplier.regNo || "—"}</p>
          </div>
          {data.openPurchases.length > 0 && (
            <>
              <h3>Unpaid purchases (oldest first — payments settle these in this order)</h3>
              <table>
                <thead><tr><th>Date</th><th>Purchase</th><th>Total</th><th>Paid</th><th>Returned</th><th>Due</th></tr></thead>
                <tbody>
                  {data.openPurchases.map((p: any) => (
                    <tr key={p.id}>
                      <td style={{ whiteSpace: "nowrap" }}>{formatDual(p.purchaseDate)}</td>
                      <td><Link href={`/purchases/${p.id}`}>{purchaseRef(p)}</Link></td>
                      <td>{rs(p.totalAmount)}</td>
                      <td>{rs(p.paidAmount)}</td>
                      <td>{p.returnedAmount ? rs(p.returnedAmount) : "—"}</td>
                      <td className="money-due">{rs(p.outstanding)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </div>
      )}

      {tab === "purchases" && (
        <div className="panel">
          <div className="grid" style={{ gridTemplateColumns: "1fr 1fr 1fr", marginTop: 0 }}>
            <input placeholder="Filter by invoice #" value={filters.invoiceNo} onChange={(e) => setFilters({ ...filters, invoiceNo: e.target.value })} />
            <label>From <input type="date" value={filters.from} onChange={(e) => setFilters({ ...filters, from: e.target.value })} /></label>
            <label>To <input type="date" value={filters.to} onChange={(e) => setFilters({ ...filters, to: e.target.value })} /></label>
          </div>
          <p className="muted">Filters narrow this list only — the totals above always cover the whole history.</p>
          <table>
            <thead>
              <tr><th>Date</th><th>Invoice</th><th>Medicines</th><th>Total</th><th>Paid</th><th>Returned</th><th>Due</th><th>Status</th><th></th></tr>
            </thead>
            <tbody>
              {purchases.map((p: any) => {
                const due = Math.max(0, p.totalAmount - p.paidAmount - p.returnedAmount);
                return (
                  <tr key={p.id}>
                    <td style={{ whiteSpace: "nowrap" }}>{formatDual(p.purchaseDate)}</td>
                    <td>{purchaseRef(p)}</td>
                    <td>{p.items.map((it: any) => `${it.medicine.name} (${it.batch.batchNumber}) ×${it.quantity}${it.freeQuantity ? `+${it.freeQuantity} free` : ""}`).join(", ")}</td>
                    <td>{rs(p.totalAmount)}</td>
                    <td>{rs(p.paidAmount)}</td>
                    <td>{p.returnedAmount ? rs(p.returnedAmount) : "—"}</td>
                    <td>{p.status === "CANCELLED" ? "—" : due > 0.004 ? <span className="money-due">{rs(due)}</span> : "—"}</td>
                    <td>{p.status === "CANCELLED" ? <span className="badge void">Voided</span> : due > 0.004 ? <span className="badge warn">Due</span> : <span className="badge ok">Paid</span>}</td>
                    <td><Link href={`/purchases/${p.id}`}>View / Print</Link></td>
                  </tr>
                );
              })}
              {!purchases.length && <tr><td colSpan={9}>No purchases match these filters.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === "payments" && (
        <div className="panel">
          <div className="toolbar">
            <input
              placeholder="Search receipt no. (SPR-…) or reference"
              value={paymentQuery}
              onChange={(e) => setPaymentQuery(e.target.value)}
              style={{ flex: 1, minWidth: 220 }}
            />
          </div>
          <table className="paymentsTable">
            <thead><tr><th>Payment / Receipt No.</th><th>Date</th><th>Amount</th><th>Method</th><th>Reference</th><th>Applied to</th><th>Recorded by</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {payments
                .filter((p: any) => {
                  const q = paymentQuery.trim().toLowerCase();
                  return !q || (p.paymentNo ?? "").toLowerCase().includes(q) || (p.reference ?? "").toLowerCase().includes(q);
                })
                .map((p: any) => {
                const applied = p.allocations.reduce((s: number, a: any) => s + a.amount, 0);
                const advance = p.status === "ACTIVE" ? Math.round((p.amount - applied) * 100) / 100 : 0;
                return (
                  <tr key={p.id}>
                    <td>{p.paymentNo ?? `#${p.id}`}{p.source === "PURCHASE_UPFRONT" && <div className="muted">paid at purchase</div>}{p.source === "BACKFILL" && <div className="muted">from old records</div>}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{formatDual(p.paidDate)}</td>
                    <td>{rs(p.amount)}</td>
                    <td>{p.method ? methodLabel[p.method] : <span className="muted">Not recorded</span>}</td>
                    <td>{p.reference || "—"}{p.notes && <div className="muted">{p.notes}</div>}</td>
                    <td style={{ whiteSpace: "normal", minWidth: 180 }}>
                      {Object.values(
                        // one line per purchase (a payment can reach the same purchase in more than one step)
                        p.allocations.reduce((acc: Record<string, any>, a: any) => {
                          const k = a.purchase ? `p${a.purchase.id}` : "opening";
                          acc[k] = acc[k] ? { ...acc[k], amount: Math.round((acc[k].amount + a.amount) * 100) / 100 } : { ...a };
                          return acc;
                        }, {})
                      ).map((a: any) => (
                        <div key={a.id}>{a.purchase ? <Link href={`/purchases/${a.purchase.id}`}>{purchaseRef(a.purchase)}</Link> : "Opening balance"}: {rs(a.amount)}</div>
                      ))}
                      {advance > 0 && <div className="money-advance">Advance: {rs(advance)}</div>}
                    </td>
                    <td>{p.createdBy?.name ?? "—"}</td>
                    <td>
                      {p.status === "VOIDED" ? (
                        <span className="badge void" title={`${p.voidReason ?? ""} — ${p.voidedBy?.name ?? ""}`}>Voided</span>
                      ) : (
                        <span className="badge ok">Active</span>
                      )}
                      {p.status === "VOIDED" && <div className="muted">{p.voidReason}{p.voidedBy ? ` (${p.voidedBy.name})` : ""}</div>}
                    </td>
                    <td>
                      <div className="paymentActions">
                        <Link href={`/suppliers/payments/${p.id}`} className="ghost" style={{ padding: "6px 10px", fontSize: 13, borderRadius: 8, textDecoration: "none", textAlign: "center" }}>Receipt</Link>
                        {p.status === "ACTIVE" && <button className="ghost danger" style={{ padding: "6px 10px", fontSize: 13 }} onClick={() => setVoiding({ id: p.id, paymentNo: p.paymentNo ?? `#${p.id}`, amount: p.amount })}>Void</button>}
                      </div>
                    </td>
                  </tr>
                );
              })}
              {!payments.length && <tr><td colSpan={9}>No payments recorded yet.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === "returns" && (
        <div className="panel">
          <table>
            <thead><tr><th>Return</th><th>Date</th><th>Purchase</th><th>Credit</th><th>Reason</th><th>Recorded by</th></tr></thead>
            <tbody>
              {returns.map((r: any) => (
                <tr key={r.id}>
                  <td>{r.returnNo ?? `#${r.id}`}</td>
                  <td style={{ whiteSpace: "nowrap" }}>{formatDual(r.returnDate)}</td>
                  <td>{r.purchase ? <Link href={`/purchases/${r.purchase.id}`}>{purchaseRef(r.purchase)}</Link> : <span className="muted">not linked</span>}</td>
                  <td>{rs(r.totalAmount)}</td>
                  <td>{r.reason || "—"}</td>
                  <td>{r.createdBy?.name ?? "—"}</td>
                </tr>
              ))}
              {!returns.length && <tr><td colSpan={6}>No purchase returns.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {tab === "ledger" && (
        <div className="panel">
          <div className="toolbar">
            <label>From <input type="date" value={ledgerRange.from} onChange={(e) => setLedgerRange({ ...ledgerRange, from: e.target.value })} /></label>
            <label>To <input type="date" value={ledgerRange.to} onChange={(e) => setLedgerRange({ ...ledgerRange, to: e.target.value })} /></label>
            <Link className="ghost" href={`/suppliers/${supplier.id}/ledger/print?${ledgerQuery()}`} target="_blank">🖨️ Print statement</Link>
            <a className="ghost" href={`/suppliers/${supplier.id}/ledger/print?${ledgerQuery()}${ledgerQuery() ? "&" : ""}autoprint=1`} target="_blank" rel="noreferrer" data-testid="supplier-print-ledger-tab">🖨️ Print ledger</a>
            <a className="ghost" href={`/api/suppliers/${supplier.id}/ledger?${ledgerQuery()}${ledgerQuery() ? "&" : ""}format=csv`}>⬇️ Export CSV</a>
          </div>
          {!ledger ? (
            <p>Loading…</p>
          ) : (
            <table>
              <thead><tr><th>Date</th><th>Type</th><th>Reference</th><th>Details</th><th style={{ textAlign: "right" }}>Debit (purchase)</th><th style={{ textAlign: "right" }}>Credit (payment/return)</th><th style={{ textAlign: "right" }}>Balance</th></tr></thead>
              <tbody>
                {ledgerRange.from && (
                  <tr><td colSpan={6}><i>Balance brought forward</i></td><td style={{ textAlign: "right" }}><BalanceText value={ledger.broughtForward} /></td></tr>
                )}
                {ledger.entries.map((e, i) => (
                  <tr key={i}>
                    <td style={{ whiteSpace: "nowrap" }}>{formatDual(e.date)}</td>
                    <td>{e.type.replace("_", " ").toLowerCase().replace(/^\w/, (c) => c.toUpperCase())}</td>
                    <td>{e.link.kind === "purchase" ? <Link href={`/purchases/${e.link.id}`}>{e.reference}</Link> : e.reference}</td>
                    <td style={{ whiteSpace: "normal" }}>
                      {e.description}
                      {e.method && <span className="muted"> · {methodLabel[e.method] ?? e.method}</span>}
                      {e.transactionRef && <span className="muted"> · {e.transactionRef}</span>}
                      {e.recordedBy && <span className="muted"> · {e.recordedBy}</span>}
                    </td>
                    <td style={{ textAlign: "right" }}>{e.debit ? e.debit.toFixed(2) : ""}</td>
                    <td style={{ textAlign: "right" }}>{e.credit ? e.credit.toFixed(2) : ""}</td>
                    <td style={{ textAlign: "right" }}><BalanceText value={e.balance} /></td>
                  </tr>
                ))}
                {!ledger.entries.length && <tr><td colSpan={7}>No entries in this period.</td></tr>}
                <tr>
                  <td colSpan={4}><b>Closing balance</b></td>
                  <td style={{ textAlign: "right" }}><b>{ledger.totals.debit.toFixed(2)}</b></td>
                  <td style={{ textAlign: "right" }}><b>{ledger.totals.credit.toFixed(2)}</b></td>
                  <td style={{ textAlign: "right" }}><b><BalanceText value={ledger.closingBalance} /></b></td>
                </tr>
              </tbody>
            </table>
          )}
        </div>
      )}

      {editing && (
        <PartyEditModal
          kind="supplier"
          record={supplier}
          onClose={() => setEditing(false)}
          onSaved={(u) => { setEditing(false); setMsg(`✅ Supplier '${u.name}' updated.`); refreshAll(); }}
        />
      )}
      {paying && <SupplierPaymentModal supplierId={supplier.id} onClose={() => setPaying(false)} onSaved={paid} />}
      {voiding && (
        <ConfirmReasonDialog
          title={`Void payment ${voiding.paymentNo}?`}
          message={<>The payment ({rs(voiding.amount)}) stays in the history marked as voided. The purchases it settled become due again.</>}
          confirmLabel="Void payment"
          onConfirm={voidPayment}
          onClose={() => setVoiding(null)}
        />
      )}
    </section>
  );
}
