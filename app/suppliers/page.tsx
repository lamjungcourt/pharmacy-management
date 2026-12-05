"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import SupplierPaymentModal, { type PaymentResult } from "@/components/SupplierPaymentModal";
import PartyEditModal from "@/components/PartyEditModal";
import { useCanEdit } from "@/components/useCanEdit";

type Supplier = {
  id: number; name: string; company?: string; contactPerson?: string; phone?: string; email?: string;
  address?: string; pan?: string; vatNo?: string; regNo?: string; paymentTerms?: string;
  dueAmount: number; payable: number; advance: number; isActive: boolean;
};

type ReceiptHit = { id: number; paymentNo: string | null; amount: number; paidDate: string; method: string | null; reference: string | null; status: string; supplier: { id: number; name: string } };

const rs = (n: number) => `Rs. ${n.toFixed(2)}`;
const emptyForm = { name: "", company: "", contactPerson: "", phone: "", email: "", address: "", pan: "", vatNo: "", regNo: "", paymentTerms: "", openingBalance: "" };

export default function SuppliersPage() {
  const [rows, setRows] = useState<Supplier[]>([]);
  const [q, setQ] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [f, setF] = useState(emptyForm);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [paying, setPaying] = useState<Supplier | null>(null);
  const [editing, setEditing] = useState<Supplier | null>(null);
  const canEdit = useCanEdit("suppliers");
  const [lastReceipt, setLastReceipt] = useState<{ id: number; no: string } | null>(null);
  const [receiptQuery, setReceiptQuery] = useState("");
  const [receiptResults, setReceiptResults] = useState<ReceiptHit[] | null>(null);
  const [receiptMsg, setReceiptMsg] = useState("");

  const load = () =>
    fetch(`/api/suppliers?q=${encodeURIComponent(q)}${showArchived ? "&includeInactive=1" : ""}`)
      .then((r) => r.json())
      .then((j) => (Array.isArray(j) ? setRows(j) : setMsg(j.error ?? "Could not load suppliers")));
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q, showArchived]);

  async function add(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setSaving(true);
    setMsg("");
    const r = await fetch("/api/suppliers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...f, openingBalance: f.openingBalance.trim() || 0 }),
    });
    const j = await r.json();
    setSaving(false);
    if (!r.ok) {
      setMsg(j.error ?? "Could not add supplier");
      return;
    }
    setF(emptyForm);
    load();
  }

  async function remove(id: number, name: string) {
    if (!confirm(`Remove "${name}"? A supplier with purchases or payments is archived (its history and any amount owed are kept; it can still be paid but gets no new purchases).`)) return;
    const r = await fetch(`/api/suppliers/${id}`, { method: "DELETE" });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      setMsg(j.error ?? "Could not remove supplier");
      return;
    }
    load();
  }

  async function findReceipt(e: React.FormEvent) {
    e.preventDefault();
    setReceiptMsg("");
    setReceiptResults(null);
    const r = await fetch(`/api/supplier-payments?q=${encodeURIComponent(receiptQuery.trim())}`);
    const j = await r.json();
    if (!r.ok) return setReceiptMsg(j.error ?? "Search failed");
    setReceiptResults(j);
    if (!j.length) setReceiptMsg("No supplier payment matches that receipt number or reference.");
  }

  function paid(s: Supplier, r: PaymentResult) {
    setPaying(null);
    setLastReceipt({ id: r.payment.id, no: r.payment.paymentNo ?? `#${r.payment.id}` });
    setMsg(
      `✅ ${r.payment.paymentNo ?? "Payment"}: ${rs(r.payment.amount)} paid to ${s.name}.` +
        (r.advanceFromThisPayment > 0 ? ` ${rs(r.advanceFromThisPayment)} kept as supplier advance.` : "") +
        ` Now owed: ${rs(r.payable)}${r.advance > 0 ? `, advance held: ${rs(r.advance)}` : ""}.`
    );
    load();
  }

  // Totals cover every supplier shown; tick "Show archived" so archived suppliers that
  // are still owed money are included (the dashboard always includes them).
  const totalPayable = rows.reduce((s, r) => s + r.payable, 0);
  const totalAdvance = rows.reduce((s, r) => s + r.advance, 0);

  return (
    <section>
      <h1>Suppliers (Party)</h1>
      <div className="cards">
        <div className="card"><span>📥</span><small>Outstanding Payables</small><strong>{rs(totalPayable)}</strong></div>
        <div className="card"><span>💳</span><small>Supplier Advances</small><strong>{rs(totalAdvance)}</strong></div>
      </div>
      <div className="panel">
        <div className="toolbar">
          <input placeholder="Search by name or company" value={q} onChange={(e) => setQ(e.target.value)} style={{ flex: 1, minWidth: 220 }} />
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 500 }}>
            <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} style={{ width: "auto" }} /> Show archived
          </label>
        </div>
        <form className="grid" onSubmit={add}>
          <input required placeholder="Name" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <input placeholder="Company" value={f.company} onChange={(e) => setF({ ...f, company: e.target.value })} />
          <input placeholder="Contact person" value={f.contactPerson} onChange={(e) => setF({ ...f, contactPerson: e.target.value })} />
          <input placeholder="Phone" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
          <input placeholder="Email" value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <input placeholder="Address" value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />
          <input placeholder="PAN" value={f.pan} onChange={(e) => setF({ ...f, pan: e.target.value })} />
          <input placeholder="VAT No." value={f.vatNo} onChange={(e) => setF({ ...f, vatNo: e.target.value })} />
          <input placeholder="Registration No." value={f.regNo} onChange={(e) => setF({ ...f, regNo: e.target.value })} />
          <input placeholder="Payment terms (e.g. Net 30)" value={f.paymentTerms} onChange={(e) => setF({ ...f, paymentTerms: e.target.value })} />
          <input
            inputMode="decimal"
            placeholder="Opening balance owed (Rs.), if any"
            title="Amount already owed to this supplier when you start using the app. It can only be changed until the first purchase or payment."
            value={f.openingBalance}
            onChange={(e) => setF({ ...f, openingBalance: e.target.value })}
          />
          <button disabled={saving}>{saving ? "Saving…" : "Add Supplier"}</button>
        </form>
        {msg && (
          <p className="notice">
            {msg}
            {lastReceipt && <> <Link href={`/suppliers/payments/${lastReceipt.id}`}>🖨️ Print receipt {lastReceipt.no}</Link></>}
          </p>
        )}
      </div>
      <div className="panel">
        <h3 style={{ marginTop: 0 }}>Find a payment receipt</h3>
        <form className="toolbar" onSubmit={findReceipt}>
          <input
            placeholder="Receipt no. (e.g. SPR-000127) or bank/cheque reference"
            value={receiptQuery}
            onChange={(e) => setReceiptQuery(e.target.value)}
            style={{ flex: 1, minWidth: 220 }}
          />
          <button disabled={!receiptQuery.trim() || (receiptQuery.trim().length < 2 && !/^\d+$/.test(receiptQuery.trim()))}>Search</button>
        </form>
        {receiptMsg && <p className="muted">{receiptMsg}</p>}
        {receiptResults && receiptResults.length > 0 && (
          <table>
            <thead><tr><th>Receipt No.</th><th>Date</th><th>Supplier</th><th>Amount</th><th>Method</th><th>Reference</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {receiptResults.map((p) => (
                <tr key={p.id}>
                  <td><b>{p.paymentNo ?? `#${p.id}`}</b></td>
                  <td>{new Date(p.paidDate).toLocaleDateString()}</td>
                  <td><Link href={`/suppliers/${p.supplier.id}`}>{p.supplier.name}</Link></td>
                  <td>{rs(p.amount)}</td>
                  <td>{p.method ?? "—"}</td>
                  <td>{p.reference ?? "—"}</td>
                  <td>{p.status === "VOIDED" ? <span className="badge void">Voided</span> : <span className="badge ok">Active</span>}</td>
                  <td><Link href={`/suppliers/payments/${p.id}`}>Receipt</Link></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div className="panel">
        <table>
          <thead>
            <tr><th>Name</th><th>Company</th><th>Phone</th><th>Email</th><th>Balance</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id}>
                <td>
                  <Link href={`/suppliers/${s.id}`}>{s.name}</Link> {!s.isActive && <span className="badge warn">Archived</span>}
                </td>
                <td>{s.company ?? "—"}</td>
                <td>{s.phone ?? "—"}</td>
                <td>{s.email ?? "—"}</td>
                <td>
                  {s.payable > 0 ? (
                    <span className="money-due">Due {rs(s.payable)}</span>
                  ) : s.advance > 0 ? (
                    <span className="money-advance">Advance {rs(s.advance)}</span>
                  ) : (
                    "Rs. 0.00"
                  )}
                </td>
                <td className="rowActions">
                  <button className="ghost" onClick={() => setPaying(s)}>Pay</button>
                  {canEdit && <button className="ghost" onClick={() => setEditing(s)} data-testid={`edit-supplier-${s.id}`}>✏️ Edit</button>}
                  <Link href={`/suppliers/${s.id}`} className="ghost" style={{ padding: "7px 10px", fontSize: 13, borderRadius: 8, textDecoration: "none" }}>View</Link>
                  <a href={`/suppliers/${s.id}/ledger/print?autoprint=1`} target="_blank" rel="noreferrer" className="ghost" style={{ padding: "7px 10px", fontSize: 13, borderRadius: 8, textDecoration: "none" }}>🖨️ Print ledger</a>
                  {s.isActive && <button className="ghost danger" onClick={() => remove(s.id, s.name)}>Remove</button>}
                </td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={6}>No suppliers found.</td></tr>}
          </tbody>
        </table>
      </div>
      {editing && (
        <PartyEditModal
          kind="supplier"
          record={editing}
          onClose={() => setEditing(null)}
          onSaved={(u) => { setEditing(null); setMsg(`✅ Supplier '${u.name}' updated.`); load(); }}
        />
      )}
      {paying && <SupplierPaymentModal supplierId={paying.id} onClose={() => setPaying(null)} onSaved={(r) => paid(paying, r)} />}
    </section>
  );
}
