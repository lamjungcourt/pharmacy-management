"use client";
import { useEffect, useMemo, useState } from "react";
import Link from "next/link";

type Batch = { id: number; batchNumber: string; quantity: number; purchaseRate: number; supplier?: { id: number; name: string } | null };
type Medicine = { id: number; name: string; sku: string; batches: Batch[] };
type Supplier = { id: number; name: string };
type PurchaseListRow = { id: number; invoiceNo?: string | null; purchaseDate: string; totalAmount: number; status: string };
type PurchaseDetail = {
  id: number;
  invoiceNo?: string | null;
  status: string;
  supplier?: { id: number; name: string } | null;
  items: { id: number; quantity: number; freeQuantity: number; amount: number; purchaseRate: number; medicineId: number; batchId: number; medicine: { name: string }; batch: { batchNumber: string; quantity: number } }[];
  returns: { items: { purchaseItemId: number | null; quantity: number }[] }[];
};
type LegacyLine = { medicineId: string; batchId: string; quantity: string };
type ReturnItem = { id: number; quantity: number; amount: number; medicine: { name: string }; batch: { batchNumber: string } };
type PurchaseReturn = {
  id: number; returnNo?: string | null; returnDate: string; reason?: string; totalAmount: number;
  supplier?: { name: string } | null; purchase?: { id: number; invoiceNo?: string | null } | null; createdBy?: { name: string } | null; items: ReturnItem[];
};

const rs = (n: number) => `Rs. ${n.toFixed(2)}`;
const purchaseRef = (p: { id: number; invoiceNo?: string | null }) => p.invoiceNo || `PUR-${String(p.id).padStart(6, "0")}`;
const emptyLegacyLine = (): LegacyLine => ({ medicineId: "", batchId: "", quantity: "" });

export default function PurchaseReturnsPage() {
  const [mode, setMode] = useState<"purchase" | "legacy">("purchase");
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState("");
  const [supplierPurchases, setSupplierPurchases] = useState<PurchaseListRow[]>([]);
  const [purchaseId, setPurchaseId] = useState("");
  const [purchase, setPurchase] = useState<PurchaseDetail | null>(null);
  const [qty, setQty] = useState<Record<number, string>>({});
  const [meds, setMeds] = useState<Medicine[]>([]);
  const [legacyLines, setLegacyLines] = useState<LegacyLine[]>([emptyLegacyLine()]);
  const [reason, setReason] = useState("");
  const [returns, setReturns] = useState<PurchaseReturn[]>([]);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);

  const load = () => fetch("/api/purchase-returns").then((r) => r.json()).then((j) => Array.isArray(j) && setReturns(j));
  const loadMeds = () => fetch("/api/medicines").then((r) => r.json()).then((j) => Array.isArray(j) && setMeds(j));

  useEffect(() => {
    fetch("/api/suppliers?includeInactive=1").then((r) => r.json()).then((j) => Array.isArray(j) && setSuppliers(j));
    loadMeds();
    load();
  }, []);

  useEffect(() => {
    setPurchaseId("");
    setPurchase(null);
    setSupplierPurchases([]);
    if (!supplierId) return;
    fetch(`/api/purchases?supplierId=${supplierId}`)
      .then((r) => r.json())
      .then((j) => Array.isArray(j) && setSupplierPurchases(j.filter((p: PurchaseListRow) => p.status !== "CANCELLED")));
  }, [supplierId]);

  const loadPurchase = (id: string) => {
    setQty({});
    setPurchase(null);
    if (!id) return;
    fetch(`/api/purchases/${id}`).then((r) => r.json()).then((j) => j.purchase && setPurchase(j.purchase));
  };
  useEffect(() => loadPurchase(purchaseId), [purchaseId]);

  // Per purchase line: how many units can still go back, and the net credit per paid unit.
  const purchaseLines = useMemo(() => {
    if (!purchase) return [];
    return purchase.items.map((it) => {
      const returned = purchase.returns.flatMap((r) => r.items).filter((ri) => ri.purchaseItemId === it.id).reduce((s, ri) => s + ri.quantity, 0);
      const returnable = Math.max(0, Math.min(it.quantity + it.freeQuantity - returned, it.batch.quantity));
      const unitCredit = it.quantity > 0 ? it.amount / it.quantity : 0;
      return { ...it, returned, returnable, unitCredit };
    });
  }, [purchase]);

  const creditPreview = purchaseLines.reduce((s, l) => s + (Number(qty[l.id]) || 0) * l.unitCredit, 0);

  // Legacy mode: batches with stock (optionally of the chosen supplier).
  const legacyMeds = useMemo(
    () =>
      meds
        .map((m) => ({ ...m, batches: m.batches.filter((b) => b.quantity > 0 && (!supplierId || b.supplier?.id === Number(supplierId))) }))
        .filter((m) => m.batches.length > 0),
    [meds, supplierId]
  );

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setMsg("");
    let body: Record<string, unknown>;
    if (mode === "purchase") {
      if (!purchase) return setMsg("Select the purchase the goods came from");
      const items = purchaseLines
        .filter((l) => Number(qty[l.id]) > 0)
        .map((l) => ({ medicineId: l.medicineId, batchId: l.batchId, purchaseItemId: l.id, quantity: Number(qty[l.id]) }));
      if (!items.length) return setMsg("Enter a return quantity for at least one line");
      body = { purchaseId: purchase.id, reason: reason || undefined, items };
    } else {
      const items = legacyLines.filter((l) => l.medicineId && l.batchId && l.quantity);
      if (!items.length) return setMsg("Add at least one item to return");
      body = {
        supplierId: supplierId || undefined,
        reason: reason || undefined,
        items: items.map((l) => ({ medicineId: Number(l.medicineId), batchId: Number(l.batchId), quantity: Number(l.quantity) })),
      };
    }
    setSaving(true);
    const r = await fetch("/api/purchase-returns", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const j = await r.json();
    setSaving(false);
    if (!r.ok) {
      setMsg(j.error ?? "Return failed");
      return;
    }
    setMsg(`✅ ${j.returnNo}: stock reduced and ${rs(j.totalAmount)} credited to ${j.supplier?.name ?? "the supplier"}.`);
    setQty({});
    setLegacyLines([emptyLegacyLine()]);
    setReason("");
    if (mode === "purchase") loadPurchase(purchaseId);
    loadMeds();
    load();
  }

  return (
    <section>
      <h1>Purchase Returns (to Supplier)</h1>
      <div className="panel">
        <h2>Return stock to supplier</h2>
        <div className="filterRow">
          <button type="button" className={`chip${mode === "purchase" ? " active" : ""}`} onClick={() => setMode("purchase")}>From a purchase</button>
          <button type="button" className={`chip${mode === "legacy" ? " active" : ""}`} onClick={() => setMode("legacy")}>Stock not bought through the app</button>
        </div>
        <form onSubmit={submit}>
          <div className="grid" style={{ gridTemplateColumns: mode === "purchase" ? "1fr 1fr 1fr" : "1fr 1fr" }}>
            <label>
              Supplier (Party)
              <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                <option value="">{mode === "purchase" ? "Select…" : "— Any —"}</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>{s.name}</option>
                ))}
              </select>
            </label>
            {mode === "purchase" && (
              <label>
                Purchase
                <select value={purchaseId} onChange={(e) => setPurchaseId(e.target.value)} disabled={!supplierId}>
                  <option value="">Select…</option>
                  {supplierPurchases.map((p) => (
                    <option key={p.id} value={p.id}>
                      {purchaseRef(p)} · {new Date(p.purchaseDate).toLocaleDateString()} · {rs(p.totalAmount)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Reason
              <input placeholder="e.g. Damaged, wrong item, near expiry" value={reason} onChange={(e) => setReason(e.target.value)} />
            </label>
          </div>

          {mode === "purchase" ? (
            purchase && (
              <>
                <table>
                  <thead>
                    <tr><th>Medicine</th><th>Batch</th><th>Bought (+free)</th><th>Already returned</th><th>Can return</th><th>Credit / unit</th><th>Return Qty</th></tr>
                  </thead>
                  <tbody>
                    {purchaseLines.map((l) => (
                      <tr key={l.id}>
                        <td>{l.medicine.name}</td>
                        <td>{l.batch.batchNumber}</td>
                        <td>{l.quantity}{l.freeQuantity ? ` + ${l.freeQuantity}` : ""}</td>
                        <td>{l.returned || "—"}</td>
                        <td>{l.returnable}</td>
                        <td>{rs(l.unitCredit)}</td>
                        <td>
                          <input className="qty" type="number" min="0" max={l.returnable} disabled={!l.returnable} value={qty[l.id] ?? ""} onChange={(e) => setQty({ ...qty, [l.id]: e.target.value })} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
                <p className="muted">
                  Credit is the price actually paid per unit (after discount, including VAT); free units carry no credit. Estimated credit: <b>{rs(creditPreview)}</b>.
                  If this purchase is already paid, the credit becomes supplier advance.
                </p>
              </>
            )
          ) : (
            <>
              <p className="muted">Only for stock that was never recorded as a purchase in this app (e.g. opening stock). It is credited at the batch&apos;s purchase rate.</p>
              <table>
                <thead>
                  <tr><th>Medicine</th><th>Batch</th><th>Available</th><th>Return Qty</th></tr>
                </thead>
                <tbody>
                  {legacyLines.map((l, i) => {
                    const batches = legacyMeds.find((m) => String(m.id) === l.medicineId)?.batches ?? [];
                    const chosen = batches.find((b) => String(b.id) === l.batchId);
                    const update = (patch: Partial<LegacyLine>) => setLegacyLines(legacyLines.map((x, j) => (j === i ? { ...x, ...patch } : x)));
                    return (
                      <tr key={i}>
                        <td>
                          <select value={l.medicineId} onChange={(e) => update({ medicineId: e.target.value, batchId: "" })}>
                            <option value="">Select…</option>
                            {legacyMeds.map((m) => (
                              <option key={m.id} value={m.id}>{m.name} ({m.sku})</option>
                            ))}
                          </select>
                        </td>
                        <td>
                          <select value={l.batchId} onChange={(e) => update({ batchId: e.target.value })} disabled={!l.medicineId}>
                            <option value="">Select…</option>
                            {batches.map((b) => (
                              <option key={b.id} value={b.id}>{b.batchNumber} {b.supplier ? `— ${b.supplier.name}` : ""}</option>
                            ))}
                          </select>
                        </td>
                        <td>{chosen ? chosen.quantity : "—"}</td>
                        <td><input className="qty" type="number" min="1" max={chosen?.quantity} value={l.quantity} onChange={(e) => update({ quantity: e.target.value })} /></td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </>
          )}
          <div className="formActions">
            {mode === "legacy" && <button type="button" className="ghost" onClick={() => setLegacyLines([...legacyLines, emptyLegacyLine()])}>+ Add line</button>}
            <button type="submit" disabled={saving}>{saving ? "Saving…" : "Save Return"}</button>
          </div>
          {msg && <p className="notice">{msg}</p>}
        </form>
      </div>
      <div className="panel">
        <h2>Recent purchase returns</h2>
        <table>
          <thead>
            <tr><th>Return</th><th>Date</th><th>Supplier</th><th>Purchase</th><th>Items</th><th>Reason</th><th>Credit</th><th>By</th></tr>
          </thead>
          <tbody>
            {returns.map((r) => (
              <tr key={r.id}>
                <td>{r.returnNo ?? `#${r.id}`}</td>
                <td>{new Date(r.returnDate).toLocaleString()}</td>
                <td>{r.supplier?.name ?? "—"}</td>
                <td>{r.purchase ? <Link href={`/purchases/${r.purchase.id}`}>{purchaseRef(r.purchase)}</Link> : "—"}</td>
                <td>{r.items.map((it) => `${it.medicine.name} (${it.batch.batchNumber}) ×${it.quantity}`).join(", ")}</td>
                <td>{r.reason ?? "—"}</td>
                <td>{rs(r.totalAmount)}</td>
                <td>{r.createdBy?.name ?? "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}
