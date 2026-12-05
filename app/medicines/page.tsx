"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { useI18n } from "@/lib/i18n";

const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const today = () => new Date().toISOString().slice(0, 10);
const round2 = (n: number) => Math.round(n * 100) / 100;
const EMPTY_MASTER = { name: "", genericName: "", strength: "", dosageForm: "", manufacturer: "", category: "", barcode: "", sku: "", minStock: "5", reorderLevel: "5" };
const EMPTY_STOCK = { batchNumber: "", quantity: "", freeQuantity: "0", purchaseRate: "", sellingRate: "", mrp: "", discount: "0", vat: "0", expiryDate: "" };

type Supplier = { id: number; name: string; payable: number; advance: number; isActive?: boolean };

export default function Medicines() {
  const { t, digits, formatDate } = useI18n();
  const [rows, setRows] = useState<any[]>([]);
  const [q, setQ] = useState("");
  const [msg, setMsg] = useState("");
  const [ok, setOk] = useState<{ text: string; purchaseId?: number; receiptId?: number; receiptNo?: string; medicineId?: number } | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [saving, setSaving] = useState(false);
  const [f, setF] = useState<Record<string, string>>({ ...EMPTY_MASTER });
  const [vatExempt, setVatExempt] = useState(false);
  const [st, setSt] = useState<Record<string, string>>({ ...EMPTY_STOCK });
  // How the stock entered here is recorded: a purchase from a vendor (default), or
  // opening stock the shop already had before using this app (no amount owed).
  const [entryType, setEntryType] = useState<"PURCHASE" | "OPENING">("PURCHASE");
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [p, setP] = useState({ supplierId: "", invoiceNo: "", purchaseDate: today(), paymentType: "CASH", paidAmount: "", paymentMethod: "CASH", paymentReference: "", creditDueDate: "" });
  const [newVendor, setNewVendor] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(newKey);

  const load = () => fetch("/api/medicines?q=" + encodeURIComponent(q)).then((r) => r.json()).then(setRows);
  const loadSuppliers = () => fetch("/api/suppliers").then((r) => (r.ok ? r.json() : [])).then((x) => setSuppliers(Array.isArray(x) ? x.filter((s: Supplier) => s.isActive !== false) : []));
  useEffect(() => { load(); }, [q]);
  useEffect(() => {
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then((me) => {
      // Adding stock on this form records a purchase: needs the Purchases "add" permission.
      const admin = !!me?.permissions?.purchases?.includes("add");
      setIsAdmin(admin);
      if (admin) loadSuppliers();
    });
  }, []);

  const SAMPLES = [
    { name: "Ibuprofen", strength: "400mg", generic: "Ibuprofen", days: 365, purchaseRate: 8, sellingRate: 13, quantity: 50, minStock: 10 },
    { name: "Azithral", strength: "250mg", generic: "Azithromycin", days: 540, purchaseRate: 22, sellingRate: 35, quantity: 30, minStock: 5 },
    { name: "Glycomet", strength: "500mg", generic: "Metformin", days: 720, purchaseRate: 6, sellingRate: 11, quantity: 60, minStock: 15 },
    { name: "Celin", strength: "500mg", generic: "Vitamin C", days: 900, purchaseRate: 4, sellingRate: 8, quantity: 100, minStock: 20 },
  ];

  function fillSample() {
    const s = SAMPLES[Math.floor(Math.random() * SAMPLES.length)];
    const stamp = Date.now().toString().slice(-5);
    const exp = new Date();
    exp.setDate(exp.getDate() + s.days);
    setMsg("");
    setF({ ...EMPTY_MASTER, name: `${s.name} ${stamp}`, genericName: s.generic, strength: s.strength, minStock: String(s.minStock), reorderLevel: String(s.minStock) });
    if (isAdmin) setSt({ ...EMPTY_STOCK, batchNumber: `SMP-${stamp}`, quantity: String(s.quantity), purchaseRate: String(s.purchaseRate), sellingRate: String(s.sellingRate), expiryDate: exp.toISOString().slice(0, 10) });
  }

  const hasStock = isAdmin && !!(st.batchNumber.trim() || Number(st.quantity) > 0);
  const lineTotal = round2((Number(st.quantity) || 0) * (Number(st.purchaseRate) || 0) - (Number(st.discount) || 0) + (Number(st.vat) || 0));
  const vendor = suppliers.find((s) => String(s.id) === p.supplierId);
  const paidNow = p.paymentType === "CASH" ? lineTotal : Number(p.paidAmount) || 0;
  const advanceUse = round2(Math.min(vendor?.advance ?? 0, Math.max(0, lineTotal - paidNow)));
  const dueAfter = round2(Math.max(0, lineTotal - paidNow - advanceUse));

  async function addVendor() {
    const name = (newVendor ?? "").trim();
    if (!name) return;
    const r = await fetch("/api/suppliers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setMsg(j.error ?? "Could not add vendor"); return; }
    await loadSuppliers();
    setP({ ...p, supplierId: String(j.id) });
    setNewVendor(null);
  }

  async function add(e: any) {
    e.preventDefault();
    if (saving) return;
    setMsg("");
    setOk(null);
    if (hasStock && entryType === "PURCHASE" && p.paymentType === "CREDIT" && !p.supplierId) {
      setMsg("Select the vendor for a credit purchase so the amount owed is tracked.");
      return;
    }
    setSaving(true);
    const body: Record<string, unknown> = { ...f, vatExempt };
    if (hasStock) {
      Object.assign(body, st, { entryType, idempotencyKey });
      if (entryType === "PURCHASE") Object.assign(body, p, { paymentReference: p.paymentMethod !== "CASH" ? p.paymentReference : "" });
      else body.supplierId = p.supplierId;
    }
    const r = await fetch("/api/medicines", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    setSaving(false);
    if (!r.ok) {
      setMsg(j.error ?? "Could not add medicine.");
      return;
    }
    const pu = j.purchase;
    let text = `✅ ${j.name} added (${j.sku})`;
    if (pu) {
      text += ` · purchase ${pu.invoiceNo ? `invoice ${pu.invoiceNo}` : `#${pu.id}`} recorded${pu.supplier ? ` for ${pu.supplier.name}` : ""}, stock +${(pu.items?.[0]?.quantity ?? 0) + (pu.items?.[0]?.freeQuantity ?? 0)}`;
      if (pu.advanceApplied > 0) text += ` · supplier advance used Rs. ${pu.advanceApplied.toFixed(2)}`;
      if (pu.paidNowAppliedToOlderDues > 0) text += ` · Rs. ${pu.paidNowAppliedToOlderDues.toFixed(2)} of the payment settled older dues first (FIFO)`;
      if (pu.paidNowKeptAsAdvance > 0) text += ` · Rs. ${pu.paidNowKeptAsAdvance.toFixed(2)} kept as supplier advance`;
      if (pu.supplier) text += ` · due on this purchase Rs. ${pu.dueAmount.toFixed(2)}`;
    } else if (hasStock) {
      text += " · opening stock added (no purchase, nothing owed)";
    }
    setOk({ text, purchaseId: pu?.id, receiptId: pu?.upfrontPayment?.id, receiptNo: pu?.upfrontPayment?.paymentNo, medicineId: j.id });
    setF({ ...EMPTY_MASTER, minStock: f.minStock, reorderLevel: f.reorderLevel });
    setVatExempt(false);
    setSt({ ...EMPTY_STOCK });
    setP({ ...p, invoiceNo: "", paidAmount: "", paymentReference: "", creditDueDate: "" });
    setIdempotencyKey(newKey());
    load();
    if (isAdmin) loadSuppliers();
  }

  async function remove(m: any) {
    if (!confirm(`Archive "${m.name}"? It will stop appearing in new purchases/sales but its history is kept.`)) return;
    setMsg("");
    const r = await fetch(`/api/medicines/${m.id}`, { method: "DELETE" });
    if (!r.ok) {
      const j = await r.json().catch(() => ({}));
      setMsg(j.error ?? "Could not archive medicine.");
      return;
    }
    load();
  }

  const field = (k: string, label: string, opts: { type?: string; required?: boolean; placeholder?: string; obj?: "f" | "st" } = {}) => {
    const obj = opts.obj ?? "f";
    const val = obj === "f" ? f[k] : st[k];
    const set = (v: string) => (obj === "f" ? setF({ ...f, [k]: v }) : setSt({ ...st, [k]: v }));
    return (
      <label key={k}>
        {label}{opts.required && " *"}
        <input name={k} type={opts.type ?? "text"} required={opts.required} placeholder={opts.placeholder} min={opts.type === "number" ? 0 : undefined} step={opts.type === "number" ? "any" : undefined} value={val} onChange={(e) => set(e.target.value)} />
      </label>
    );
  };

  return (
    <section>
      <h1>{t("medicines")}</h1>
      <div className="panel">
        <input
          placeholder={t("searchMedicineAll")}
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
        <div className="formActions" style={{ marginTop: 10 }}>
          <button type="button" className="ghost" onClick={fillSample}>{t("fillSampleMedicine")}</button>
        </div>
        <form className="medForm" onSubmit={add}>
          <h3>1. Medicine details</h3>
          <div className="medGrid">
            {field("name", "Medicine name", { required: true, placeholder: "e.g. Paracetamol" })}
            {field("genericName", t("genericName"), { placeholder: "e.g. Acetaminophen" })}
            {field("strength", "Strength", { placeholder: "e.g. 500mg" })}
            {field("dosageForm", "Form", { placeholder: "Tablet, Syrup…" })}
            {field("manufacturer", t("manufacturer"))}
            {field("category", t("category"))}
            {field("sku", t("sku"), { placeholder: "Blank = automatic (MED-00001)" })}
            {field("barcode", t("barcode"))}
            {field("minStock", t("minStock"), { type: "number" })}
            {field("reorderLevel", t("reorderLevel"), { type: "number" })}
            <label style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400 }}>
              <input type="checkbox" style={{ width: "auto" }} checked={vatExempt} onChange={(e) => setVatExempt(e.target.checked)} data-testid="vat-exempt" />
              VAT-exempt item (no VAT on sales)
            </label>
          </div>

          {isAdmin && (
            <>
              <h3>2. Stock received <span className="muted">(optional — fill to add stock now)</span></h3>
              <div className="medGrid">
                {field("batchNumber", t("batchNumber"), { obj: "st", required: hasStock })}
                {field("quantity", "Quantity", { obj: "st", type: "number", required: hasStock })}
                {field("freeQuantity", "Free quantity (bonus)", { obj: "st", type: "number" })}
                {field("expiryDate", t("expiryDate"), { obj: "st", type: "date", required: hasStock })}
                {field("purchaseRate", "Buy price (per unit)", { obj: "st", type: "number", required: hasStock })}
                {field("sellingRate", "Selling price (per unit)", { obj: "st", type: "number", placeholder: "Blank = same as buy price" })}
                {field("mrp", "MRP (per unit, optional)", { obj: "st", type: "number", placeholder: "As printed on the pack" })}
                {st.mrp !== "" && st.sellingRate !== "" && Number(st.sellingRate) > Number(st.mrp) && <p className="notice warn" style={{ gridColumn: "1 / -1", margin: 0 }}>Selling price is above the MRP — please check.</p>}
                {field("discount", "Discount (Rs., whole line)", { obj: "st", type: "number" })}
                {field("vat", "VAT (Rs., whole line)", { obj: "st", type: "number" })}
              </div>

              {hasStock && (
                <>
                  <h3>3. Where this stock came from</h3>
                  <div className="entryType">
                    <label><input type="radio" name="entryType" checked={entryType === "PURCHASE"} onChange={() => setEntryType("PURCHASE")} /> New purchase from a vendor <span className="muted">(recorded in Purchases, vendor due &amp; ledger)</span></label>
                    <label><input type="radio" name="entryType" checked={entryType === "OPENING"} onChange={() => setEntryType("OPENING")} /> Opening stock already in the shop <span className="muted">(no purchase, nothing owed)</span></label>
                  </div>
                  <div className="medGrid">
                    <label>
                      Vendor (Party){entryType === "PURCHASE" && p.paymentType === "CREDIT" && " *"}
                      <select name="supplierId" value={p.supplierId} onChange={(e) => setP({ ...p, supplierId: e.target.value })}>
                        <option value="">— None —</option>
                        {suppliers.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name}{s.payable > 0 ? ` (Due Rs. ${s.payable.toFixed(2)})` : s.advance > 0 ? ` (Advance Rs. ${s.advance.toFixed(2)})` : ""}
                          </option>
                        ))}
                      </select>
                      {newVendor === null ? (
                        <button type="button" className="ghost linkBtn" onClick={() => setNewVendor("")}>+ Add new vendor</button>
                      ) : (
                        <span className="inlineAdd">
                          <input autoFocus placeholder="New vendor name" value={newVendor} onChange={(e) => setNewVendor(e.target.value)} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addVendor())} />
                          <button type="button" onClick={addVendor}>Save</button>
                          <button type="button" className="ghost" onClick={() => setNewVendor(null)}>✕</button>
                        </span>
                      )}
                    </label>
                    {entryType === "PURCHASE" && (
                      <>
                        <label>Invoice No.<input name="invoiceNo" placeholder="e.g. INV-001" value={p.invoiceNo} onChange={(e) => setP({ ...p, invoiceNo: e.target.value })} /></label>
                        <label>Purchase date<input name="purchaseDate" type="date" max={today()} value={p.purchaseDate} onChange={(e) => setP({ ...p, purchaseDate: e.target.value })} /></label>
                        <label>
                          Payment
                          <select name="paymentType" value={p.paymentType} onChange={(e) => setP({ ...p, paymentType: e.target.value })}>
                            <option value="CASH">Paid in full now</option>
                            <option value="CREDIT">Credit (pay vendor later / part paid)</option>
                          </select>
                        </label>
                        {p.paymentType === "CREDIT" && (
                          <>
                            <label>Amount paid now<input name="paidAmount" type="number" min={0} step="any" placeholder="0 if nothing paid" value={p.paidAmount} onChange={(e) => setP({ ...p, paidAmount: e.target.value })} /></label>
                          </>
                        )}
                        {paidNow > 0 && p.supplierId && (
                          <>
                            <label>
                              Paid by
                              <select name="paymentMethod" value={p.paymentMethod} onChange={(e) => setP({ ...p, paymentMethod: e.target.value })}>
                                <option value="CASH">Cash</option>
                                <option value="BANK">Bank transfer</option>
                                <option value="CHEQUE">Cheque</option>
                                <option value="WALLET">Wallet (eSewa, Khalti…)</option>
                                <option value="CARD">Card</option>
                              </select>
                            </label>
                            {p.paymentMethod !== "CASH" && (
                              <label>{p.paymentMethod === "CHEQUE" ? "Cheque number" : p.paymentMethod === "BANK" ? "Bank reference" : "Transaction reference"}<input maxLength={100} value={p.paymentReference} onChange={(e) => setP({ ...p, paymentReference: e.target.value })} /></label>
                            )}
                          </>
                        )}
                      </>
                    )}
                  </div>
                  {entryType === "PURCHASE" && (
                    <p className="medSummary">
                      Purchase total: <b>Rs. {lineTotal.toFixed(2)}</b> · Paid now: <b>Rs. {paidNow.toFixed(2)}</b>
                      {advanceUse > 0 && <> · Supplier advance used: <b className="money-advance">Rs. {advanceUse.toFixed(2)}</b></>}
                      {" · "}{p.supplierId ? <>Added to {vendor?.name ?? "vendor"} due: <b>Rs. {dueAfter.toFixed(2)}</b></> : "Select a vendor to track what is owed"}
                    </p>
                  )}
                </>
              )}
            </>
          )}
          <div className="formActions">
            <button type="submit" disabled={saving}>{saving ? "Saving…" : hasStock && entryType === "PURCHASE" ? "Add medicine + record purchase" : t("addMedicine")}</button>
          </div>
        </form>
        {!isAdmin && <p className="notice">Note: as a Cashier you can add the medicine record; an Admin adds its stock via Purchases.</p>}
        {msg && <p className="notice error">{msg}</p>}
        {ok && (
          <p className="notice">
            {ok.text}
            {ok.purchaseId && <> · <Link href={`/purchases/${ok.purchaseId}`}>View purchase</Link></>}
            {ok.receiptId && <> · <Link href={`/suppliers/payments/${ok.receiptId}`}>🖨️ Receipt {ok.receiptNo}</Link></>}
            {ok.medicineId && <> · <Link href={`/purchases?medicineId=${ok.medicineId}`}>Buy more of it later</Link></>}
          </p>
        )}
      </div>
      <div className="panel">
        <table>
          <thead>
            <tr>
              <th>{t("medicine")}</th><th>{t("sku")}</th><th>{t("batch")}</th><th>{t("expiryDate")}</th><th>{t("qty")}</th>
              {isAdmin && <th>{t("buy")}</th>}
              <th>{t("sell")}</th><th>{t("status")}</th><th></th>
            </tr>
          </thead>
          <tbody>
            {rows.flatMap((m) =>
              (m.batches.length ? m.batches : [null]).map((b: any, i: number) => (
                <tr key={b?.id ?? `${m.id}-empty-${i}`}>
                  <td><Link href={`/medicines/${m.id}`}>{m.name}</Link></td>
                  <td>{m.sku}</td>
                  <td>{b?.batchNumber ?? "—"}</td>
                  <td>{b ? formatDate(b.expiryDate) : "—"}</td>
                  <td>{digits(b?.quantity ?? 0)}</td>
                  {isAdmin && <td>{b?.purchaseRate != null ? digits(b.purchaseRate) : "—"}</td>}
                  <td>{b?.sellingRate != null ? digits(b.sellingRate) : "—"}</td>
                  <td>{!b ? `— ${t("noStock")}` : b.expiryDate < new Date().toISOString() ? `🔴 ${t("expired")}` : b.quantity <= m.minStock ? `⚠️ ${t("lowStock")}` : `🟢 ${t("safe")}`}</td>
                  <td className="rowActions">
                    <Link href={`/medicines/${m.id}`} className="ghost" style={{ padding: "7px 10px", fontSize: 13, borderRadius: 8, textDecoration: "none" }}>{t("view")}</Link>
                    {isAdmin && <button className="ghost danger" onClick={() => remove(m)}>{t("archive")}</button>}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}
