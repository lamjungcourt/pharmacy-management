"use client";
// RC3.2: the "what will happen" screen of a purchase amendment. Presentational only — it renders
// the server's dry-run preview exactly as returned (nothing is recalculated in the browser).
import { changeLabel, describeDecision, day, money, signedMoney, type DecisionView, type LineView, type PlanView } from "@/lib/purchase-amend-ui";

const Delta = ({ n }: { n: number }) => (Math.abs(n) < 0.005 ? <span className="muted">no change</span> : <b>{signedMoney(n)}</b>);

const fmtVal = (k: string, v: unknown) => {
  if (v == null || v === "") return "none";
  if (k === "expiryDate") return day(String(v));
  if (typeof v === "number") return k === "quantity" || k === "freeQuantity" || k === "medicineId" ? String(v) : money(v);
  return String(v);
};

function Decisions({ items }: { items: DecisionView[] }) {
  const shown = items.filter((d) => d.action !== "MATCH" || items.length <= 2);
  if (!shown.length) return null;
  return (
    <ul className="decisionList">
      {shown.map((d, i) => (
        <li key={i} className={d.action === "KEPT_EXISTING" ? "keep" : undefined}>{describeDecision(d)}</li>
      ))}
    </ul>
  );
}

export default function PurchaseAmendImpact({ plan, nameById }: { plan: PlanView; nameById: Record<number, string> }) {
  const { header: h, lines: L, stock, supplier, cash } = plan;
  const rows: { key: string; label: string; before: number; after: number; diff: number; strong?: boolean }[] = [
    { key: "subtotal", label: "Subtotal", before: h.before.subtotal, after: h.after.subtotal, diff: h.difference.subtotal },
    { key: "discount", label: "Discount", before: h.before.discountAmount, after: h.after.discountAmount, diff: h.difference.discount },
    { key: "vat", label: "VAT", before: h.before.vatAmount, after: h.after.vatAmount, diff: h.difference.vat },
    { key: "landed", label: "Landed charges", before: h.before.landedCharges, after: h.after.landedCharges, diff: h.difference.landedCharges },
    { key: "rounding", label: "Rounding", before: h.before.roundingAmount, after: h.after.roundingAmount, diff: h.difference.rounding },
    { key: "total", label: "Invoice total", before: h.before.totalAmount, after: h.after.totalAmount, diff: h.difference.total, strong: true },
    { key: "paid", label: "Paid so far", before: h.before.paidAmount, after: h.after.paidAmount, diff: h.after.paidAmount - h.before.paidAmount },
    { key: "due", label: plan.supplierless ? "Still to pay" : "Supplier due on this invoice", before: h.before.dueAmount, after: h.after.dueAmount, diff: h.difference.due, strong: true },
  ];
  const nm = (id: number) => nameById[id] ?? `Medicine #${id}`;
  const lineCols = (l: LineView) => (
    <>
      <td className="num">{l.quantity}{l.freeQuantity ? ` + ${l.freeQuantity} free` : ""}</td>
      <td className="num">{money(l.purchaseRate)}</td>
      <td className="num">{money(l.sellingRate)}{l.mrp != null ? ` / MRP ${money(l.mrp)}` : ""}</td>
      <td className="num">{l.discount ? money(l.discount) : "—"}</td>
      <td className="num">{l.vat ? `${money(l.vat)}${l.vatRate != null ? ` (${l.vatRate}%)` : ""}` : "—"}</td>
      <td className="num"><b>{money(l.amount)}</b></td>
      <td className="num">{l.landedUnitCost != null ? money(l.landedUnitCost) : "—"}</td>
    </>
  );
  const head = (first: string) => (
    <thead><tr><th>{first}</th><th>Batch</th><th className="num">Quantity</th><th className="num">Buy</th><th className="num">Sell</th><th className="num">Discount</th><th className="num">VAT</th><th className="num">Amount</th><th className="num">Landed / unit</th></tr></thead>
  );

  return (
    <div data-testid="amend-impact">
      <section className="amendSection" style={{ padding: 0 }}>
        <h3>Invoice totals</h3>
        <div style={{ overflowX: "auto" }}>
          <table className="amendTable" data-testid="impact-summary">
            <thead><tr><th>&nbsp;</th><th className="num">Now</th><th className="num">After amendment</th><th className="num">Change</th></tr></thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key} data-testid={`impact-row-${r.key}`}>
                  <td>{r.strong ? <b>{r.label}</b> : r.label}</td>
                  <td className="num">{money(r.before)}</td>
                  <td className="num">{r.strong ? <b>{money(r.after)}</b> : money(r.after)}</td>
                  <td className="num"><Delta n={r.diff} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted" style={{ marginTop: 6 }}>Rs. — amounts come from the same calculation used when a purchase is first recorded. The invoice reference and the supplier invoice number do not change.</p>
      </section>

      {supplier && (
        <section className="amendSection" data-testid="impact-supplier">
          <h3>Supplier balance — {supplier.name}</h3>
          <div className="preview">
            Owed to supplier: <b>Rs. {money(supplier.balanceBefore)}</b> → <b>Rs. {money(supplier.balanceAfter)}</b> <Delta n={supplier.balanceAfter - supplier.balanceBefore} />
            <br />Existing payments and how they were applied are not touched. No supplier advance is used by this amendment.
          </div>
        </section>
      )}
      {cash.required && (
        <section className="amendSection" data-testid="impact-cash">
          <h3>Cash purchase</h3>
          <div className="preview warn">
            {cash.direction === "ADDITIONAL_CASH_PAID" && <>The invoice goes <b>up</b> by <b>Rs. {money(cash.expectedDifference)}</b>. You must confirm that this additional cash was actually paid.</>}
            {cash.direction === "CASH_REFUNDED" && <>The invoice goes <b>down</b> by <b>Rs. {money(Math.abs(cash.expectedDifference))}</b>. You must confirm that this cash was actually refunded to you.</>}
            {cash.direction === "NONE" && <>The invoice total does not change, so no cash moves. You still confirm with your password.</>}
          </div>
        </section>
      )}

      {L.added.length > 0 && (
        <section className="amendSection" data-testid="impact-added">
          <h3>Medicines added <span className="muted">({L.added.length})</span></h3>
          <div style={{ overflowX: "auto" }}>
            <table className="amendTable">
              {head("Medicine")}
              <tbody>
                {L.added.map((l, i) => (
                  <tr key={i} className="addedRow">
                    <td className="wrap"><b>{l.medicineName}</b></td>
                    <td className="wrap">{l.batchNumber}<div className="muted">exp {day(l.expiryDate)}</div></td>
                    {lineCols(l)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {L.edited.length > 0 && (
        <section className="amendSection" data-testid="impact-edited">
          <h3>Medicines changed <span className="muted">({L.edited.length})</span></h3>
          <div style={{ overflowX: "auto" }}>
            <table className="amendTable">
              <thead><tr><th>Medicine</th><th>What changes</th><th className="num">Line amount</th></tr></thead>
              <tbody>
                {L.edited.map((l) => (
                  <tr key={l.purchaseItemId} className="changedRow">
                    <td className="wrap"><b>{l.medicineName}</b><div className="muted">batch {l.batchNumber}</div></td>
                    <td className="wrap">
                      {Object.entries(l.changes).map(([k, c]) => (
                        <div key={k}>{changeLabel[k] ?? k}: {fmtVal(k, c.from)} → <b>{fmtVal(k, c.to)}</b></div>
                      ))}
                      {l.batch.decisions.length > 0 && <Decisions items={l.batch.decisions} />}
                    </td>
                    <td className="num">{money(l.amount)} → <b>{money(l.after.amount)}</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {L.removed.length > 0 && (
        <section className="amendSection" data-testid="impact-removed">
          <h3>Medicines removed <span className="muted">({L.removed.length})</span></h3>
          <div style={{ overflowX: "auto" }}>
            <table className="amendTable">
              {head("Medicine")}
              <tbody>
                {L.removed.map((l) => (
                  <tr key={l.purchaseItemId} className="removedRow">
                    <td className="wrap">{l.medicineName}</td>
                    <td className="wrap">{l.batchNumber}</td>
                    {lineCols(l)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {L.valueChanges.some((v) => v.cause === "INVOICE_RECALCULATION") && (
        <section className="amendSection" data-testid="impact-recalc">
          <h3>Existing lines whose values change <span className="muted">(you did not edit these)</span></h3>
          <p className="muted" style={{ margin: "0 0 6px" }}>The invoice discount and landed charges are shared across all lines, so adding or changing lines moves a few cents or rupees between them. Recorded values on these lines will be replaced:</p>
          <div style={{ overflowX: "auto" }}>
            <table className="amendTable">
              <thead><tr><th>Medicine</th><th className="num">Discount</th><th className="num">VAT</th><th className="num">Amount</th><th className="num">Landed / unit</th></tr></thead>
              <tbody>
                {L.valueChanges.filter((v) => v.cause === "INVOICE_RECALCULATION").map((v) => (
                  <tr key={v.purchaseItemId} className="changedRow">
                    <td className="wrap">{v.medicineName}</td>
                    <td className="num">{money(v.before.discount)} → <b>{money(v.after.discount)}</b></td>
                    <td className="num">{money(v.before.vat)} → <b>{money(v.after.vat)}</b></td>
                    <td className="num">{money(v.before.amount)} → <b>{money(v.after.amount)}</b></td>
                    <td className="num">{money(v.before.landedUnitCost)} → <b>{money(v.after.landedUnitCost)}</b></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      <section className="amendSection" data-testid="impact-stock">
        <h3>Stock and batches <span className="muted">(only what changes is listed; other lines’ stock is untouched)</span></h3>
        {stock.batches.length === 0 ? (
          <p className="muted">No stock moves. Only the invoice values change.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table className="amendTable">
              <thead><tr><th>Medicine / batch</th><th className="num">Stock now</th><th className="num">Stock after</th><th className="num">Change</th><th>Batch handling</th></tr></thead>
              <tbody>
                {stock.batches.map((b) => (
                  <tr key={b.batchRef}>
                    <td className="wrap"><b>{nm(b.medicineId)}</b><div className="muted">batch {b.batchNumber}{b.created ? " — new batch" : ""}</div></td>
                    <td className="num">{b.quantityBefore}</td>
                    <td className="num"><b>{b.quantityAfter}</b></td>
                    <td className="num">{b.delta === 0 ? <span className="muted">0</span> : <span className={b.delta > 0 ? "deltaUp" : "deltaDown"}>{b.delta > 0 ? `+${b.delta}` : `−${Math.abs(b.delta)}`}</span>}</td>
                    <td className="wrap">{b.decisions.length ? <Decisions items={b.decisions} /> : <span className="muted">{b.created ? "Created with this line’s values" : "Quantity only"}</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {stock.movements.length > 0 && (
          <p className="muted" style={{ marginTop: 6 }}>
            {stock.movements.length} stock-history entr{stock.movements.length === 1 ? "y" : "ies"} will be recorded
            ({stock.movements.filter((m) => m.type === "PURCHASE").length} purchase, {stock.movements.filter((m) => m.type === "ADJUSTMENT").length} adjustment). Existing stock history is never rewritten.
          </p>
        )}
      </section>

      {L.unchanged.length > 0 && <p className="muted" data-testid="impact-unchanged">{L.unchanged.length} line{L.unchanged.length > 1 ? "s" : ""} not changed — same record, same stock history.</p>}

      {plan.warnings.length > 0 && (
        <div className="preview warn" role="note" data-testid="impact-warnings" style={{ marginTop: 12 }}>
          <b>Please note</b>
          <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>{plan.warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </div>
      )}
    </div>
  );
}
