"use client";
import SaleEditModal from "@/components/SaleEditModal";
import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";
import ConfirmReasonDialog from "@/components/ConfirmReasonDialog";

type Sale = {
  id: number; invoiceNo: string; saleDate: string; total: number; paid: number; paymentMethod: string; cancelled: boolean; cancelReason?: string | null;
  customer?: { name: string } | null;
  cashier: { name: string };
  items: { id: number }[];
};

export default function SalesHistoryPage() {
  const { t, digits, formatDate } = useI18n();
  const [rows, setRows] = useState<Sale[]>([]);
  const [q, setQ] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [admin, setAdmin] = useState(false);
  const [voiding, setVoiding] = useState<Sale | null>(null);
  const [editing, setEditing] = useState<number | null>(null);
  const [msg, setMsg] = useState("");
  useEffect(() => {
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((m) => setAdmin(m?.role === "PHARMACY_ADMIN")).catch(() => {});
  }, []);
  async function doVoid(reason: string) {
    if (!voiding) return;
    const r = await fetch(`/api/sales/${voiding.id}/void`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error ?? "Could not void the sale");
    setMsg(`✅ ${voiding.invoiceNo} voided: stock restored${j.sale?.voidRefund > 0 ? `, refund Rs. ${Number(j.sale.voidRefund).toFixed(2)} to the customer` : ""}.`);
    setVoiding(null);
    load();
  }

  function load() {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    fetch("/api/sales?" + params.toString()).then((r) => r.json()).then(setRows);
  }

  useEffect(() => {
    load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const totalRevenue = rows.reduce((s, r) => s + (r.cancelled ? 0 : r.total), 0);

  return (
    <section>
      <h1>{t("salesHistory")}</h1>
      <div className="panel">
        <div className="grid" style={{ gridTemplateColumns: "2fr 1fr 1fr 1fr" }}>
          <input placeholder={t("searchInvoiceOrCustomer")} value={q} onChange={(e) => setQ(e.target.value)} />
          <input type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
          <input type="date" value={to} onChange={(e) => setTo(e.target.value)} />
          <button onClick={load}>{t("search")}</button>
        </div>
        <p className="notice">{digits(rows.length)} {t("billsCountTotal")} · {t("total")}: Rs. {digits(totalRevenue.toFixed(2))}</p>
        <table>
          <thead>
            <tr><th>{t("invoice")}</th><th>{t("date")}</th><th>{t("customer")}</th><th>{t("cashier")}</th><th>{t("items")}</th><th>{t("total")}</th><th>{t("payment")}</th><th></th></tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={s.id} style={s.cancelled ? { opacity: 0.5 } : undefined}>
                <td>{s.invoiceNo}</td>
                <td>{formatDate(s.saleDate)}</td>
                <td>{s.customer?.name ?? t("walkIn")}</td>
                <td>{s.cashier.name}</td>
                <td>{digits(s.items.length)}</td>
                <td>Rs. {digits(s.total.toFixed(2))}</td>
                <td>{s.paymentMethod}{s.cancelled ? ` (${t("cancelled")})` : ""}</td>
                <td>
                  <a className="ghost printLink" href={`/billing/print/${s.id}`} target="_blank" rel="noreferrer">🖨️ {t("print")}</a>
                  {admin && !s.cancelled && <button className="ghost" style={{ marginLeft: 6 }} onClick={() => { setMsg(""); setEditing(s.id); }} data-testid={`edit-${s.id}`}>Edit</button>}
                  {admin && !s.cancelled && <button className="ghost danger" style={{ marginLeft: 6 }} onClick={() => { setMsg(""); setVoiding(s); }} data-testid={`void-${s.id}`}>Void</button>}
                  {(s as any).editCount > 0 && <span className="badge warn" style={{ marginLeft: 6 }} title="This bill was edited; earlier versions are kept">revised</span>}
                  {s.cancelled && s.cancelReason && <span className="muted" title={s.cancelReason}> · {s.cancelReason}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {msg && <p className="notice">{msg}</p>}
      {editing != null && (
        <SaleEditModal saleId={editing} onClose={() => setEditing(null)} onSaved={(m) => { setEditing(null); setMsg(m); load(); }} />
      )}
      {voiding && (
        <ConfirmReasonDialog
          title={`Void ${voiding.invoiceNo}?`}
          message={<>Stock is put back{voiding.paid > 0 ? `, and Rs. ${Math.min(voiding.paid, voiding.total).toFixed(2)} paid at the counter is recorded as refunded` : ""}. A customer balance from this bill is removed. The bill stays in history marked as voided.</>}
          warning="A bill with returns or with customer payments applied cannot be voided."
          confirmLabel="Void sale"
          onConfirm={doVoid}
          onClose={() => setVoiding(null)}
        />
      )}
    </section>
  );
}
