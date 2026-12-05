"use client";
import { useEffect, useState, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import DualDateInput from "@/components/DualDateInput";
import { formatDual, nepalYmd } from "@/lib/nepali-date";

type Batch = { id: number; batchNumber: string; purchaseRate?: number; sellingRate: number; mrp?: number | null; expiryDate: string; quantity: number };
type Medicine = { id: number; name: string; sku: string; genericName?: string | null; strength?: string | null; batches: Batch[] };
type Supplier = { id: number; name: string; dueAmount: number; payable: number; advance: number };
type Line = {
  medicineId: string; batchNumber: string; quantity: string; freeQuantity: string;
  purchaseRate: string; sellingRate: string; mrp: string; vat: string; expiryDate: string; ccRate: string;
};
type PurchaseItem = { id: number; quantity: number; freeQuantity: number; purchaseRate: number; amount: number; medicine: { name: string }; batch: { batchNumber: string } };
type Purchase = {
  id: number;
  invoiceNo?: string | null;
  purchaseDate: string;
  totalAmount: number;
  paidAmount: number;
  returnedAmount: number;
  dueAmount: number;
  status: string;
  supplier?: { id: number; name: string } | null;
  items: PurchaseItem[];
};

const emptyLine = (): Line => ({ medicineId: "", batchNumber: "", quantity: "", freeQuantity: "0", purchaseRate: "", sellingRate: "", mrp: "", vat: "0", expiryDate: "", ccRate: "" });
const todayNepal = () => nepalYmd(new Date());
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;

function PurchasesPageInner() {
  const [meds, setMeds] = useState<Medicine[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState("");
  const [newSupplierName, setNewSupplierName] = useState("");
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [invoiceNo, setInvoiceNo] = useState("");
  const [purchaseDate, setPurchaseDate] = useState(todayNepal);
  const [paymentType, setPaymentType] = useState<"CASH" | "CREDIT">("CASH");
  const [paidDate, setPaidDate] = useState(todayNepal);
  // One discount for the whole invoice (by % or by amount) and rounding to the rupee.
  const [discountMode, setDiscountMode] = useState<"PERCENT" | "AMOUNT">("PERCENT");
  const [discountValue, setDiscountValue] = useState("");
  const [roundOff, setRoundOff] = useState(true);
  const [invoiceFileUrl, setInvoiceFileUrl] = useState("");
  const [invoiceFileName, setInvoiceFileName] = useState("");
  const [fileMsg, setFileMsg] = useState("");
  const searchParams = useSearchParams();
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [paidAmount, setPaidAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("CASH");
  const [paymentReference, setPaymentReference] = useState("");
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [lastReceipt, setLastReceipt] = useState<{ id: number; no: string } | null>(null);
  // One key per purchase being entered: a double click or a retried request is recorded once.
  const [idempotencyKey, setIdempotencyKey] = useState(newKey);

  const load = () => fetch("/api/purchases").then((r) => r.json()).then(setPurchases);
  const loadSuppliers = () => fetch("/api/suppliers").then((r) => r.json()).then(setSuppliers);

  useEffect(() => {
    fetch("/api/medicines").then((r) => r.json()).then((m) => {
      const list: Medicine[] = m.map((x: any) => ({ id: x.id, name: x.name, sku: x.sku, genericName: x.genericName, strength: x.strength, batches: x.batches ?? [] }));
      setMeds(list);
      const medicineId = searchParams.get("medicineId");
      if (medicineId && list.some((x: Medicine) => String(x.id) === medicineId)) {
        const last = [...(list.find((x) => String(x.id) === medicineId)?.batches ?? [])].sort((a, b) => b.id - a.id)[0];
        const filled = { ...emptyLine(), medicineId, purchaseRate: last?.purchaseRate != null ? String(last.purchaseRate) : "", sellingRate: last ? String(last.sellingRate) : "" };
        setLines((prev) => (prev.length === 1 && !prev[0].medicineId ? [filled] : prev));
      }
    });
    loadSuppliers();
    load();
    const supplierId = searchParams.get("supplierId");
    if (supplierId) setSupplierId(supplierId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateLine(i: number, patch: Partial<Line>) {
    setLines((prev) => {
      const next = [...prev];
      next[i] = { ...next[i], ...patch };
      return next;
    });
  }

  // Everything already known about a medicine is filled in for you: choosing it fills
  // the last buy / selling price; choosing one of its existing batches also fills the
  // expiry date. You only type what is new on this invoice (quantity, new batch…).
  const latestBatch = (m?: Medicine) => (m?.batches.length ? [...m.batches].sort((a, b) => b.id - a.id)[0] : undefined);
  function chooseMedicine(i: number, medicineId: string, list = meds) {
    if (medicineId === "__new") { setNewMed({ line: i, name: "", genericName: "", strength: "" }); return; }
    const last = latestBatch(list.find((m) => String(m.id) === medicineId));
    const l = lines[i] ?? emptyLine();
    updateLine(i, {
      medicineId,
      purchaseRate: l.purchaseRate || (last?.purchaseRate != null ? String(last.purchaseRate) : ""),
      sellingRate: l.sellingRate || (last ? String(last.sellingRate) : ""),
      mrp: l.mrp || (last?.mrp != null ? String(last.mrp) : ""),
    });
  }
  function chooseBatch(i: number, batchNumber: string) {
    const l = lines[i];
    const b = meds.find((m) => String(m.id) === l.medicineId)?.batches.find((x) => x.batchNumber.toLowerCase() === batchNumber.trim().toLowerCase());
    updateLine(i, b
      ? { batchNumber, expiryDate: b.expiryDate.slice(0, 10), purchaseRate: b.purchaseRate != null ? String(b.purchaseRate) : l.purchaseRate, sellingRate: String(b.sellingRate), mrp: b.mrp != null ? String(b.mrp) : l.mrp }
      : { batchNumber });
  }

  const [newMed, setNewMed] = useState<{ line: number; name: string; genericName: string; strength: string } | null>(null);
  async function saveNewMedicine() {
    if (!newMed || !newMed.name.trim()) return;
    setMsg("");
    const r = await fetch("/api/medicines", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: newMed.name, genericName: newMed.genericName, strength: newMed.strength }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setMsg(j.error ?? "Could not add medicine"); return; }
    const added: Medicine = { id: j.id, name: j.name, sku: j.sku, genericName: j.genericName, strength: j.strength, batches: [] };
    const list = [...meds, added].sort((a, b) => a.name.localeCompare(b.name));
    setMeds(list);
    updateLine(newMed.line, { medicineId: String(j.id) });
    setNewMed(null);
  }
  const medLabel = (m: Medicine) => `${m.name}${m.strength && !m.name.includes(m.strength) ? ` ${m.strength}` : ""}${m.genericName ? ` · ${m.genericName}` : ""} (${m.sku})`;

  function fillSampleLine() {
    setMsg("");
    if (!meds.length) {
      setMsg("No medicines yet — add one on the Medicines page first (it has a 🎲 Fill Sample Medicine button too).");
      return;
    }
    const med = meds[Math.floor(Math.random() * meds.length)];
    const stamp = Date.now().toString().slice(-6);
    const purchaseRate = Math.floor(Math.random() * 20) + 5; // Rs. 5–24
    const sellingRate = Math.round(purchaseRate * 1.35);
    const quantity = (Math.floor(Math.random() * 8) + 2) * 10; // 20–90, step 10
    const exp = new Date();
    exp.setDate(exp.getDate() + 365);
    const sample: Line = {
      medicineId: String(med.id),
      batchNumber: `PB-${stamp}`,
      quantity: String(quantity),
      freeQuantity: "0",
      purchaseRate: String(purchaseRate),
      sellingRate: String(sellingRate),
      mrp: "",
      vat: "0",
      ccRate: "",
      expiryDate: exp.toISOString().slice(0, 10),
    };
    const emptyIdx = lines.findIndex((l) => !l.medicineId && !l.batchNumber && !l.quantity);
    if (emptyIdx >= 0) {
      updateLine(emptyIdx, { ...sample, purchaseRate: String(latestBatch(med)?.purchaseRate ?? purchaseRate), sellingRate: String(latestBatch(med)?.sellingRate ?? sellingRate) });
    } else {
      setLines([...lines, sample]);
    }
  }

  const subtotal = lines.reduce((s, l) => s + (Number(l.quantity) || 0) * (Number(l.purchaseRate) || 0), 0);
  const vatTotal = lines.reduce((s, l) => s + (Number(l.vat) || 0), 0);
  // Same arithmetic as the server (lib/purchase-service.ts), in paisa.
  const subtotalP = Math.round(subtotal * 100);
  const dv = Number(discountValue) || 0;
  const discountP = discountMode === "PERCENT" ? Math.round((subtotalP * dv) / 100) : Math.round(dv * 100);
  const discountError =
    dv < 0 ? "Discount cannot be negative" : discountMode === "PERCENT" && dv > 100 ? "Discount % cannot be more than 100" : discountP > subtotalP ? "Discount cannot be more than the subtotal" : "";
  const discountTotal = discountError ? 0 : discountP / 100;
  const discountPctShown = subtotalP > 0 ? (discountP / subtotalP) * 100 : 0;
  const linesTotalP = subtotalP - (discountError ? 0 : discountP) + Math.round(vatTotal * 100);
  const roundingP = roundOff ? Math.round(linesTotalP / 100) * 100 - linesTotalP : 0;
  const rounding = roundingP / 100;
  const total = round2((linesTotalP + roundingP) / 100);
  const effectivePaid = paymentType === "CASH" ? total : Number(paidAmount) || 0;
  const selectedSupplier = suppliers.find((s) => String(s.id) === supplierId);
  // Supplier advance is applied automatically to the new purchase (oldest dues first).
  const advanceAvailable = selectedSupplier?.advance ?? 0;
  const advanceToApply = round2(Math.min(advanceAvailable, Math.max(0, total - effectivePaid)));
  const due = round2(Math.max(0, total - effectivePaid - advanceToApply));

  async function addSupplierInline() {
    const name = newSupplierName.trim();
    if (!name) return;
    setMsg("");
    const r = await fetch("/api/suppliers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const j = await r.json();
    if (!r.ok) {
      setMsg(j.error ?? "Could not add vendor");
      return;
    }
    await loadSuppliers();
    setSupplierId(String(j.id));
    setNewSupplierName("");
    setAddingSupplier(false);
  }

  function handleInvoiceFile(file: File | undefined) {
    setFileMsg("");
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      setFileMsg("File is too large — please attach an image/PDF under 4 MB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setInvoiceFileUrl(String(reader.result));
      setInvoiceFileName(file.name);
    };
    reader.readAsDataURL(file);
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setMsg("");
    setLastReceipt(null);
    const items = lines.filter((l) => l.medicineId && l.batchNumber && l.quantity && l.expiryDate);
    if (!items.length) {
      setMsg("Add at least one complete line item");
      return;
    }
    if (paymentType === "CREDIT" && !supplierId) {
      setMsg("Select or add a vendor to record a credit purchase");
      return;
    }
    if (paymentType === "CREDIT" && (Number(paidAmount) || 0) > total) {
      setMsg("Amount paid now cannot be more than the net total");
      return;
    }
    if (discountError) {
      setMsg(discountError);
      return;
    }
    const paidNow = paymentType === "CASH" ? total : Number(paidAmount) || 0;
    setSaving(true);
    const r = await fetch("/api/purchases", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        supplierId: supplierId || undefined,
        invoiceNo: invoiceNo || undefined,
        purchaseDate,
        paidAmount: paidNow,
        paymentType,
        paymentMethod: paidNow > 0 ? paymentMethod : undefined,
        paymentReference: paidNow > 0 && paymentMethod !== "CASH" && paymentReference ? paymentReference : undefined,
        paidDate: paidNow > 0 ? paidDate : undefined,
        discountPercent: discountMode === "PERCENT" && dv > 0 ? dv : undefined,
        discountAmount: discountMode === "AMOUNT" && dv > 0 ? dv : undefined,
        roundOff,
        invoiceFileUrl: invoiceFileUrl || undefined,
        invoiceFileName: invoiceFileName || undefined,
        idempotencyKey,
        items: items.map((l) => ({
          medicineId: l.medicineId,
          batchNumber: l.batchNumber,
          quantity: l.quantity,
          freeQuantity: l.freeQuantity || 0,
          purchaseRate: l.purchaseRate || 0,
          sellingRate: l.sellingRate || l.purchaseRate || 0,
          vat: l.vat || 0,
          ccRate: l.ccRate === "" ? undefined : l.ccRate,
          mrp: l.mrp === "" ? undefined : l.mrp,
          expiryDate: l.expiryDate,
        })),
      }),
    });
    const j = await r.json().catch(() => ({ error: "Purchase failed" }));
    setSaving(false);
    if (!r.ok) {
      // The same key is kept, so retrying after a network error cannot record it twice.
      setMsg(j.error ?? "Purchase failed");
      return;
    }
    setMsg(
      "✅ Purchase recorded and stock updated" +
        (j.advanceApplied > 0 ? ` · supplier advance applied: Rs. ${j.advanceApplied.toFixed(2)}` : "") +
        (j.paidNowAppliedToOlderDues > 0 ? ` · Rs. ${j.paidNowAppliedToOlderDues.toFixed(2)} of the amount paid now settled older dues first (FIFO)` : "") +
        (j.paidNowKeptAsAdvance > 0 ? ` · Rs. ${j.paidNowKeptAsAdvance.toFixed(2)} kept as supplier advance` : "") +
        (j.supplierId ? ` · still due on this purchase: Rs. ${j.dueAmount.toFixed(2)}` : "")
    );
    if (j.upfrontPayment) setLastReceipt({ id: j.upfrontPayment.id, no: j.upfrontPayment.paymentNo ?? `#${j.upfrontPayment.id}` });
    setIdempotencyKey(newKey());
    setLines([emptyLine()]);
    setPaidAmount("");
    setPaymentReference("");
    setInvoiceNo("");
    setPaymentType("CASH");
    setPaidDate(todayNepal());
    setDiscountValue("");
    setInvoiceFileUrl("");
    setInvoiceFileName("");
    load();
    loadSuppliers();
    fetch("/api/medicines").then((r) => r.json()).then((m) => setMeds(m.map((x: any) => ({ id: x.id, name: x.name, sku: x.sku, genericName: x.genericName, strength: x.strength, batches: x.batches ?? [] }))));
  }

  return (
    <section>
      <h1>Purchases (Stock In)</h1>
      <div className="panel">
        <h2>Record a purchase</h2>
        <form onSubmit={submit}>
          <div className="grid" style={{ gridTemplateColumns: "1fr 1fr 1fr 1.4fr 1fr" }}>
            <label>
              Vendor (Party)
              <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                <option value="">— None —</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.payable > 0 ? ` (Due Rs. ${s.payable.toFixed(2)})` : s.advance > 0 ? ` (Advance Rs. ${s.advance.toFixed(2)})` : ""}
                  </option>
                ))}
              </select>
              {!addingSupplier ? (
                <button type="button" className="ghost" style={{ marginTop: 6 }} onClick={() => setAddingSupplier(true)}>
                  + Add new vendor
                </button>
              ) : (
                <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                  <input
                    autoFocus
                    placeholder="New vendor name"
                    value={newSupplierName}
                    onChange={(e) => setNewSupplierName(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addSupplierInline())}
                  />
                  <button type="button" onClick={addSupplierInline}>Save</button>
                  <button type="button" className="ghost" onClick={() => { setAddingSupplier(false); setNewSupplierName(""); }}>Cancel</button>
                </div>
              )}
            </label>
            <label>
              Invoice No.
              <input placeholder="e.g. INV-001" value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} />
            </label>
            <label>
              Purchase Date
              <DualDateInput value={purchaseDate} onChange={setPurchaseDate} max={todayNepal()} testId="purchase-date" />
            </label>
            <label>
              Payment Type
              <select value={paymentType} onChange={(e) => setPaymentType(e.target.value as "CASH" | "CREDIT")}>
                <option value="CASH">Cash (paid in full now)</option>
                <option value="CREDIT">Credit (pay vendor later)</option>
              </select>
              {paymentType === "CASH" ? (
                <label style={{ display: "block", marginTop: 6, fontWeight: 400 }}>
                  Cash paid date
                  <DualDateInput value={paidDate} onChange={setPaidDate} max={todayNepal()} testId="paid-date" />
                </label>
              ) : (
                <>
                  <input
                    type="number"
                    min="0"
                    placeholder="Amount paid now (optional, 0 if none)"
                    value={paidAmount}
                    onChange={(e) => setPaidAmount(e.target.value)}
                    style={{ marginTop: 6 }}
                  />
                  {Number(paidAmount) > 0 && (
                    <label style={{ display: "block", marginTop: 6, fontWeight: 400 }}>
                      Date paid
                      <DualDateInput value={paidDate} onChange={setPaidDate} max={todayNepal()} testId="paid-date" />
                    </label>
                  )}
                </>
              )}
              {effectivePaid > 0 && supplierId && (
                <>
                  <label style={{ display: "block", marginTop: 6, fontWeight: 400 }}>
                    Paid by
                    <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
                      <option value="CASH">Cash</option>
                      <option value="BANK">Bank transfer</option>
                      <option value="CHEQUE">Cheque</option>
                      <option value="WALLET">Wallet (eSewa, Khalti…)</option>
                      <option value="CARD">Card</option>
                    </select>
                  </label>
                  {paymentMethod !== "CASH" && <input
                    placeholder={paymentMethod === "CHEQUE" ? "Cheque number" : paymentMethod === "BANK" ? "Bank reference" : "Transaction reference"}
                    value={paymentReference}
                    maxLength={100}
                    onChange={(e) => setPaymentReference(e.target.value)}
                    style={{ marginTop: 6 }}
                  />}
                </>
              )}
            </label>
            <label>
              Attach invoice (photo / PDF)
              <input type="file" accept="image/*,application/pdf" onChange={(e) => handleInvoiceFile(e.target.files?.[0])} />
              {invoiceFileName && <span style={{ display: "block", fontSize: 12, marginTop: 4 }}>📎 {invoiceFileName} <button type="button" className="ghost" style={{ padding: "2px 8px", fontSize: 11 }} onClick={() => { setInvoiceFileUrl(""); setInvoiceFileName(""); }}>Remove</button></span>}
              {fileMsg && <span style={{ display: "block", color: "#c0392b", fontSize: 12 }}>{fileMsg}</span>}
            </label>
          </div>
          <div className="formActions" style={{ marginBottom: 10 }}>
            <button type="button" className="ghost" onClick={fillSampleLine}>🎲 Fill Sample Line</button>
          </div>
          <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Medicine</th><th>Batch # <span className="muted">(pick to auto-fill)</span></th><th>Qty</th><th>Free</th><th title="Rate for the free units (optional, information only)">CC rate <span className="muted">(free)</span></th><th>Buy rate</th><th>Sell rate</th><th title="Maximum retail price on the pack (optional)">MRP</th>
                <th>VAT</th><th>Expiry</th><th style={{ textAlign: "right" }}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    <select value={l.medicineId} onChange={(e) => chooseMedicine(i, e.target.value)} style={{ minWidth: 190 }}>
                      <option value="">Select…</option>
                      <option value="__new">+ New medicine…</option>
                      {meds.map((m) => (
                        <option key={m.id} value={m.id}>{medLabel(m)}</option>
                      ))}
                    </select>
                    {newMed?.line === i && (
                      <div className="newMedInline">
                        <input autoFocus placeholder="Medicine name *" value={newMed.name} onChange={(e) => setNewMed({ ...newMed, name: e.target.value })} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), saveNewMedicine())} />
                        <input placeholder="Generic name" value={newMed.genericName} onChange={(e) => setNewMed({ ...newMed, genericName: e.target.value })} />
                        <input placeholder="Strength" value={newMed.strength} onChange={(e) => setNewMed({ ...newMed, strength: e.target.value })} />
                        <span><button type="button" onClick={saveNewMedicine}>Add</button> <button type="button" className="ghost" onClick={() => setNewMed(null)}>Cancel</button></span>
                      </div>
                    )}
                  </td>
                  <td>
                    <input list={`batches-${i}`} value={l.batchNumber} placeholder="New or existing" onChange={(e) => chooseBatch(i, e.target.value)} />
                    <datalist id={`batches-${i}`}>
                      {(meds.find((m) => String(m.id) === l.medicineId)?.batches ?? []).map((b) => (
                        <option key={b.id} value={b.batchNumber}>{`exp ${b.expiryDate.slice(0, 10)} · stock ${b.quantity}`}</option>
                      ))}
                    </datalist>
                  </td>
                  <td><input className="qty" type="number" value={l.quantity} onChange={(e) => updateLine(i, { quantity: e.target.value })} /></td>
                  <td><input className="qty" type="number" min="0" value={l.freeQuantity} onChange={(e) => updateLine(i, { freeQuantity: e.target.value })} aria-label="Free quantity" /></td>
                  <td><input className="qty" type="number" min="0" step="0.01" placeholder="optional" value={l.ccRate} onChange={(e) => updateLine(i, { ccRate: e.target.value })} aria-label="CC rate for free units" /></td>
                  <td><input className="qty" type="number" value={l.purchaseRate} onChange={(e) => updateLine(i, { purchaseRate: e.target.value })} /></td>
                  <td>
                    <input className="qty" type="number" value={l.sellingRate} onChange={(e) => updateLine(i, { sellingRate: e.target.value })} aria-label="Selling rate" />
                    {l.mrp !== "" && l.sellingRate !== "" && Number(l.sellingRate) > Number(l.mrp) && <small style={{ color: "#b54708", display: "block" }} data-testid={`above-mrp-${i}`}>above MRP</small>}
                  </td>
                  <td><input className="qty" type="number" min="0" step="0.01" placeholder="optional" value={l.mrp} onChange={(e) => updateLine(i, { mrp: e.target.value })} aria-label="MRP" /></td>
                  <td><input className="qty" type="number" value={l.vat} onChange={(e) => updateLine(i, { vat: e.target.value })} /></td>
                  <td><input type="date" value={l.expiryDate} onChange={(e) => updateLine(i, { expiryDate: e.target.value })} /></td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>{((Number(l.quantity) || 0) * (Number(l.purchaseRate) || 0)).toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <div className="purchaseTotals" data-testid="purchase-totals">
            <h3 style={{ margin: "0 0 8px" }}>Invoice discount <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>(one discount for the whole invoice)</span></h3>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <select value={discountMode} onChange={(e) => { setDiscountMode(e.target.value as "PERCENT" | "AMOUNT"); setDiscountValue(""); }} aria-label="Discount type" data-testid="discount-mode">
                <option value="PERCENT">Discount %</option>
                <option value="AMOUNT">Discount amount (Rs.)</option>
              </select>
              <input type="number" min="0" step="0.01" max={discountMode === "PERCENT" ? 100 : undefined} placeholder={discountMode === "PERCENT" ? "e.g. 2" : "e.g. 443.47"} value={discountValue} onChange={(e) => setDiscountValue(e.target.value)} style={{ width: 140 }} aria-label="Discount value" data-testid="discount-value" />
              <label style={{ display: "inline-flex", gap: 6, alignItems: "center", fontWeight: 400 }}>
                <input type="checkbox" checked={roundOff} onChange={(e) => setRoundOff(e.target.checked)} style={{ width: "auto" }} data-testid="round-off" /> Round net total to the nearest rupee
              </label>
            </div>
            {discountError && <p className="notice error" style={{ marginTop: 8 }}>{discountError}</p>}
            <table style={{ maxWidth: 420, marginLeft: "auto", marginTop: 8 }}>
              <tbody>
                <tr><td>Total</td><td style={{ textAlign: "right" }} data-testid="t-subtotal">{subtotal.toFixed(2)}</td></tr>
                <tr><td>Less discount{discountTotal > 0 ? ` (${discountPctShown.toFixed(2)}%)` : ""}</td><td style={{ textAlign: "right" }} data-testid="t-discount">{discountTotal ? `-${discountTotal.toFixed(2)}` : "0.00"}</td></tr>
                {vatTotal > 0 && <tr><td>VAT</td><td style={{ textAlign: "right" }}>{vatTotal.toFixed(2)}</td></tr>}
                {roundOff && <tr><td>Rounding</td><td style={{ textAlign: "right" }} data-testid="t-rounding">{rounding.toFixed(2)}</td></tr>}
                <tr><td><b>Net total</b></td><td style={{ textAlign: "right" }}><b data-testid="t-net">Rs. {total.toFixed(2)}</b></td></tr>
              </tbody>
            </table>
          </div>
          <p>
            Net total: <b>Rs. {total.toFixed(2)}</b> · Paid now: <b>Rs. {effectivePaid.toFixed(2)}</b> ·{" "}
            {advanceToApply > 0 && <span>Supplier advance applied: <b className="money-advance">Rs. {advanceToApply.toFixed(2)}</b> · </span>}
            {supplierId ? <span>Will add to Vendor due: <b>Rs. {due.toFixed(2)}</b></span> : <span>Select a vendor to track due</span>}
          </p>
          <div className="formActions">
            <button type="button" className="ghost" onClick={() => setLines([...lines, emptyLine()])}>+ Add line</button>
            <button type="submit" disabled={saving}>{saving ? "Saving…" : "Save Purchase"}</button>
          </div>
          {msg && (
            <p className="notice">
              {msg}
              {lastReceipt && <> <Link href={`/suppliers/payments/${lastReceipt.id}`}>🖨️ Print payment receipt {lastReceipt.no}</Link></>}
            </p>
          )}
        </form>
      </div>
      <div className="panel">
        <h2>Recent purchases</h2>
        <table>
          <thead>
            <tr><th>Date</th><th>Invoice</th><th>Supplier (Party)</th><th>Items</th><th>Total</th><th>Paid</th><th>Returned</th><th>Due</th><th>Status</th><th></th></tr>
          </thead>
          <tbody>
            {purchases.map((p) => (
              <tr key={p.id}>
                <td style={{ whiteSpace: "nowrap" }}>{formatDual(p.purchaseDate)}</td>
                <td>{p.invoiceNo ?? `#${p.id}`}</td>
                <td>{p.supplier ? <Link href={`/suppliers/${p.supplier.id}`}>{p.supplier.name}</Link> : "—"}</td>
                <td>{p.items.map((it) => `${it.medicine.name} (${it.batch.batchNumber}) ×${it.quantity}${it.freeQuantity ? `+${it.freeQuantity} free` : ""}`).join(", ")}</td>
                <td>Rs. {p.totalAmount.toFixed(2)}</td>
                <td>Rs. {p.paidAmount.toFixed(2)}</td>
                <td>{p.returnedAmount ? `Rs. ${p.returnedAmount.toFixed(2)}` : "—"}</td>
                <td>{p.status !== "CANCELLED" && p.dueAmount > 0 ? <b style={{ color: "#c0392b" }}>Rs. {p.dueAmount.toFixed(2)}</b> : "—"}</td>
                <td>{p.status === "CANCELLED" ? <span className="badge void">Voided</span> : p.dueAmount > 0 ? <span className="badge warn">Due</span> : <span className="badge ok">Paid</span>}</td>
                <td><Link href={`/purchases/${p.id}`}>View / Print</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function PurchasesPage() {
  return (
    <Suspense fallback={<section><p>Loading…</p></section>}>
      <PurchasesPageInner />
    </Suspense>
  );
}
