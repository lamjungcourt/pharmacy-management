"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useLanguage } from "@/lib/i18n";
import { usePermissions } from "@/components/PermissionsProvider";

type Supplier = {
  id: number;
  name: string;
  company?: string;
  phone?: string;
  email?: string;
  address?: string;
  panNumber?: string;
  vatNumber?: string;
  notes?: string;
  dueAmount: number;
};
type Payment = { id: number; amount: number; receiptNo?: string; paidDate: string; supplier: { id: number; name: string } };

const emptyForm = { name: "", company: "", phone: "", email: "", address: "", panNumber: "", vatNumber: "", notes: "" };

export default function SuppliersPage() {
  const { t, digits, formatDate } = useLanguage();
  const { can } = usePermissions();
  const canAdd = can("suppliers", "add");
  const canEdit = can("suppliers", "edit");
  const canDelete = can("suppliers", "delete");
  const [rows, setRows] = useState<Supplier[]>([]);
  const [payments, setPayments] = useState<Payment[]>([]);
  const [q, setQ] = useState("");
  const [f, setF] = useState(emptyForm);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [msg, setMsg] = useState("");

  const load = () => fetch("/api/suppliers?q=" + encodeURIComponent(q)).then((r) => (r.ok ? r.json() : [])).then(setRows);
  const loadPayments = () => fetch("/api/supplier-payments").then((r) => (r.ok ? r.json() : [])).then(setPayments).catch(() => {});
  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);
  useEffect(() => { loadPayments(); }, []);

  function startEdit(s: Supplier) {
    setMsg("");
    setEditingId(s.id);
    setF({
      name: s.name,
      company: s.company ?? "",
      phone: s.phone ?? "",
      email: s.email ?? "",
      address: s.address ?? "",
      panNumber: s.panNumber ?? "",
      vatNumber: s.vatNumber ?? "",
      notes: s.notes ?? "",
    });
  }

  function cancelEdit() {
    setEditingId(null);
    setF(emptyForm);
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setMsg("");
    const r = await fetch(editingId ? `/api/suppliers/${editingId}` : "/api/suppliers", {
      method: editingId ? "PUT" : "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(f),
    });
    const j = await r.json();
    if (!r.ok) {
      setMsg(j.error ?? (editingId ? t("couldNotSaveSupplier") : t("couldNotAddSupplier")));
      return;
    }
    setF(emptyForm);
    setEditingId(null);
    load();
  }

  async function remove(id: number) {
    if (!confirm(t("confirmDeleteSupplier"))) return;
    await fetch(`/api/suppliers/${id}`, { method: "DELETE" });
    load();
  }

  async function pay(s: Supplier) {
    const amountStr = prompt(`${t("cashPaidTo")} ${s.name} (${t("currentDueParen")}: Rs. ${digits(s.dueAmount.toFixed(2))}):`);
    if (!amountStr) return;
    const amount = Number(amountStr);
    if (!amount || amount <= 0) return;
    const receiptNo = prompt(t("cashReceiptNo")) || undefined;
    const r = await fetch(`/api/suppliers/${s.id}/pay`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount, receiptNo }),
    });
    const j = await r.json();
    if (!r.ok) {
      setMsg(j.error ?? t("paymentFailed"));
      return;
    }
    setMsg(`✅ ${t("recordedReceivedFrom")} Rs. ${digits(amount.toFixed(2))} ${t("paidToSuffix")} ${s.name}`);
    load();
    loadPayments();
  }

  const totalDue = rows.reduce((s, r) => s + r.dueAmount, 0);

  return (
    <section>
      <h1>{t("suppliersTitle")}</h1>
      <div className="cards">
        <div className="card"><span>📥</span><small>{t("totalDueToSuppliers")}</small><strong>Rs. {digits(totalDue.toFixed(2))}</strong></div>
      </div>
      <div className="panel">
        <input placeholder={t("searchByNameOrCompany")} value={q} onChange={(e) => setQ(e.target.value)} />
        {(canAdd || editingId) && (
        <form className="grid" onSubmit={save}>
          <input required placeholder={t("name")} value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} />
          <input placeholder={t("companyLabel")} value={f.company} onChange={(e) => setF({ ...f, company: e.target.value })} />
          <input placeholder={t("phone")} value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} />
          <input placeholder={t("emailLabel")} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} />
          <input placeholder={t("address")} value={f.address} onChange={(e) => setF({ ...f, address: e.target.value })} />
          <input placeholder={t("panNumber")} value={f.panNumber} onChange={(e) => setF({ ...f, panNumber: e.target.value })} />
          <input placeholder={t("vatNumber")} value={f.vatNumber} onChange={(e) => setF({ ...f, vatNumber: e.target.value })} />
          <input placeholder={t("notesLabel")} value={f.notes} onChange={(e) => setF({ ...f, notes: e.target.value })} />
          <div className="formActions">
            <button>{editingId ? t("save") : t("addSupplierBtn")}</button>
            {editingId && <button type="button" className="ghost" onClick={cancelEdit}>{t("cancel")}</button>}
          </div>
        </form>
        )}
        {msg && <p className="notice">{msg}</p>}
      </div>
      <div className="panel">
        <table>
          <thead>
            <tr><th>{t("name")}</th><th>{t("companyLabel")}</th><th>{t("phone")}</th><th>{t("emailLabel")}</th><th>{t("panNumber")}</th><th>{t("vatNumber")}</th><th>{t("dueBaki")}</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id}>
                <td><Link href={`/suppliers/${s.id}`}>{s.name}</Link></td>
                <td>{s.company ?? "—"}</td>
                <td>{s.phone ?? "—"}</td>
                <td>{s.email ?? "—"}</td>
                <td>{s.panNumber ?? "—"}</td>
                <td>{s.vatNumber ?? "—"}</td>
                <td>{s.dueAmount > 0 ? <b style={{ color: "#c0392b" }}>Rs. {digits(s.dueAmount.toFixed(2))}</b> : s.dueAmount < 0 ? <b style={{ color: "#27ae60" }}>{t("creditLabel")} Rs. {digits(Math.abs(s.dueAmount).toFixed(2))}</b> : `Rs. ${digits("0.00")}`}</td>
                <td className="rowActions">
                  <Link className="ghost" href={`/suppliers/${s.id}`}>{t("viewDetails")}</Link>
                  {canEdit && <button className="ghost" onClick={() => startEdit(s)}>{t("edit")}</button>}
                  {canEdit && s.dueAmount > 0 && <button className="ghost" onClick={() => pay(s)}>{t("payBtn")}</button>}
                  {canDelete && <button className="ghost danger" onClick={() => remove(s.id)}>{t("delete")}</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="panel">
        <h2>{t("partyReceipts")}</h2>
        <table>
          <thead>
            <tr><th>{t("dateCol")}</th><th>{t("partyName")}</th><th>{t("cashReceiptNo")}</th><th>{t("totalAmount")}</th></tr>
          </thead>
          <tbody>
            {payments.map((p) => (
              <tr key={p.id}>
                <td>{formatDate(p.paidDate, true)}</td>
                <td><Link href="/suppliers">{p.supplier.name}</Link></td>
                <td>{p.receiptNo ?? "—"}</td>
                <td>Rs. {digits(p.amount.toFixed(2))}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <p className="formActions"><Link href="/">← {t("dashboard")}</Link></p>
      </div>
    </section>
  );
}
