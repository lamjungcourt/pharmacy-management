"use client";
import { useEffect, useState } from "react";
import { useI18n } from "@/lib/i18n";

type Batch = { id: number; batchNumber: string; quantity: number; sellingRate: number; purchaseRate?: number; expiryDate: string };
type Medicine = { id: number; name: string; sku: string; batches: Batch[] };
type CartLine = { medicineId: number; batchId: number; name: string; batch: string; qty: number; rate: number };
type Customer = { id: number; name: string; phone?: string };
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;

export default function Billing() {
  const { t, digits } = useI18n();
  const [meds, setMeds] = useState<Medicine[]>([]);
  const [q, setQ] = useState("");
  const [cart, setCart] = useState<CartLine[]>([]);
  const [paid, setPaid] = useState("");
  const [discount, setDiscount] = useState("");
  const [msg, setMsg] = useState("");
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [customerId, setCustomerId] = useState("");
  const [lastSaleId, setLastSaleId] = useState<number | null>(null);
  const [vatRate, setVatRate] = useState(0);
  const [applyVat, setApplyVat] = useState(true);
  const [saving, setSaving] = useState(false);
  // One key per bill: a double click or a retried request saves the bill once.
  const [billKey, setBillKey] = useState(newKey);

  useEffect(() => {
    fetch("/api/medicines?q=" + encodeURIComponent(q)).then((r) => r.json()).then(setMeds);
  }, [q]);

  useEffect(() => {
    fetch("/api/customers").then((r) => r.json()).then(setCustomers).catch(() => {});
    fetch("/api/settings").then((r) => r.json()).then((s) => setVatRate(Number(s?.vatRate ?? 0))).catch(() => {});
  }, []);

  function add(m: Medicine) {
    const b = m.batches.find((x) => x.quantity > 0);
    if (!b) return;
    setCart([...cart, { medicineId: m.id, batchId: b.id, name: m.name, batch: b.batchNumber, qty: 1, rate: b.sellingRate }]);
  }

  const subtotal = cart.reduce((s, x) => s + x.qty * x.rate, 0);
  const taxable = Math.max(0, subtotal - Number(discount || 0));
  const tax = applyVat ? Math.round(taxable * vatRate) / 100 : 0; // VAT to the paisa (same as the server)
  const total = taxable + tax;
  const paidNum = paid === "" ? total : Number(paid);
  const creditDue = Math.max(0, total - paidNum);

  async function sale() {
    if (saving) return;
    setMsg("");
    setSaving(true);
    const r = await fetch("/api/sales", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        items: cart.map((x) => ({ medicineId: x.medicineId, batchId: x.batchId, quantity: x.qty })),
        discount: Number(discount || 0),
        paid: paid === "" ? undefined : Number(paid),
        idempotencyKey: billKey,
        paymentMethod: "CASH",
        customerId: customerId || undefined,
        applyVat: vatRate > 0 ? applyVat : false,
      }),
    });
    const j = await r.json().catch(() => ({}));
    setSaving(false);
    if (!r.ok) {
      // Same key kept: retrying after a network error cannot create a second bill.
      setMsg(j.error ?? t("saleFailed"));
      return;
    }
    setBillKey(newKey());
    setMsg(`✅ ${t("saleCompleted")}: ${j.invoiceNo}`);
    setLastSaleId(j.id);
    setCart([]);
    setPaid("");
    setDiscount("");
    setApplyVat(true); // next bill starts with the pharmacy's default (VAT on when a rate is set)
  }

  return (
    <section>
      <h1>{t("newSaleBilling")}</h1>
      <div className="pos">
        <div className="panel">
          <input
            autoFocus
            placeholder={t("searchMedicineFull")}
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          {meds.slice(0, 8).map((m) => (
            <button className="suggest" key={m.id} onClick={() => add(m)}>
              {m.name} — {m.sku}
            </button>
          ))}
        </div>
        <div className="panel">
          <table>
            <thead>
              <tr>
                <th>{t("medicine")}</th>
                <th>{t("batch")}</th>
                <th>{t("qty")}</th>
                <th>{t("rate")}</th>
                <th>{t("amount")}</th>
              </tr>
            </thead>
            <tbody>
              {cart.map((x, i) => (
                <tr key={i}>
                  <td>{x.name}</td>
                  <td>{x.batch}</td>
                  <td>
                    <input
                      className="qty"
                      type="number"
                      min="1"
                      value={x.qty}
                      onChange={(e) => {
                        const c = [...cart];
                        c[i].qty = Number(e.target.value);
                        setCart(c);
                      }}
                    />
                  </td>
                  <td>{digits(x.rate)}</td>
                  <td>{digits((x.qty * x.rate).toFixed(2))}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="totals">
            <label>
              {t("customerOptional")}
              <select value={customerId} onChange={(e) => setCustomerId(e.target.value)}>
                <option value="">{t("walkIn")}</option>
                {customers.map((c) => (
                  <option key={c.id} value={c.id}>{c.name}</option>
                ))}
              </select>
            </label>
            <p>{t("subtotal")}: Rs. {digits(subtotal.toFixed(2))}</p>
            <input placeholder={t("discount")} type="number" value={discount} onChange={(e) => setDiscount(e.target.value)} />
            {vatRate > 0 && (
              <label style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 600 }}>
                <input type="checkbox" style={{ width: "auto" }} checked={applyVat} onChange={(e) => setApplyVat(e.target.checked)} data-testid="apply-vat" />
                {t("applyVat", "Apply VAT")} ({digits(vatRate)}%)
              </label>
            )}
            {vatRate > 0 && applyVat && <p>{t("vat")} ({digits(vatRate)}%): Rs. {digits(tax.toFixed(2))}</p>}
            {vatRate > 0 && !applyVat && <p className="muted">{t("noVat", "No VAT on this bill")}</p>}
            <h2>{t("total")}: Rs. {digits(total.toFixed(2))}</h2>
            <input placeholder={t("amountPaidOptional")} type="number" value={paid} onChange={(e) => setPaid(e.target.value)} />
            {creditDue > 0 && (
              <p className="notice">
                {customerId
                  ? `⚠️ Rs. ${digits(creditDue.toFixed(2))} ${t("credit")} (उधारो) — ${t("due")}.`
                  : `⚠️ ${t("customer")}? Rs. ${digits(creditDue.toFixed(2))} ${t("due")} (${t("credit")}).`}
              </p>
            )}
            <button onClick={sale} disabled={saving || !cart.length || (creditDue > 0 && !customerId)}>{saving ? "…" : t("completeSale")}</button>
            {msg && <p className="notice">{msg}</p>}
            {lastSaleId && (
              <a className="printLink" href={`/billing/print/${lastSaleId}`} target="_blank" rel="noreferrer">
                🖨️ {t("printLastInvoice")}
              </a>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
