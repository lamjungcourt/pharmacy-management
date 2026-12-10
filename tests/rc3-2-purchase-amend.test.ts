// RC3.2 Phase C: purchase invoice amendment (additive stock, ledger protection, concurrency tokens).
import { describe, expect, it } from "vitest";
import { testDb as db } from "./db";
import { asAdmin, makeMedicine, makeSupplier } from "./helpers";
import { amendNow, items, makePurchase, newLine, preflight, preview, stockTx } from "./rc3-2-amend-helpers";

async function base(opts: { supplier?: boolean; paid?: number; terms?: Record<string, unknown> } = {}) {
  const sup = opts.supplier === false ? null : await makeSupplier();
  const a = await makeMedicine("BaseA");
  const b = await makeMedicine("BaseB");
  const p = await makePurchase({
    supplierId: sup?.id,
    paid: opts.paid,
    terms: opts.terms,
    lines: [
      { medicineId: a.id, batchNumber: "BA-1", quantity: 10, purchaseRate: 10 }, // 100
      { medicineId: b.id, batchNumber: "BB-1", quantity: 5, purchaseRate: 20 }, // 100
    ],
  });
  return { sup, a, b, p };
}

describe("amend: additions", () => {
  it("adds one medicine: new item + new batch + one PURCHASE movement; old lines untouched; totals and supplier due follow", async () => {
    await asAdmin();
    const { sup, p } = await base();
    const before = await items(p.id);
    const txBefore = await stockTx(p.id);
    const { line, m } = await newLine("Added1", { quantity: 6, purchaseRate: 20 }); // +120

    const { prev, res } = await amendNow(p.id, { add: [line] });
    expect(prev.status, JSON.stringify(prev.body)).toBe(200);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(res.body.replayed).toBe(false);

    const after = await items(p.id);
    expect(after).toHaveLength(3);
    expect(after.slice(0, 2).map((i) => i.id)).toEqual(before.map((i) => i.id)); // ids preserved
    expect(after.slice(0, 2).map((i) => [i.amount, i.discount, i.vat, i.quantity])).toEqual(before.map((i) => [i.amount, i.discount, i.vat, i.quantity]));
    const added = after[2];
    expect([added.medicineId, added.amount, added.quantity]).toEqual([m.id, 120, 6]);

    const batch = await db.medicineBatch.findUniqueOrThrow({ where: { id: added.batchId } });
    expect([batch.quantity, batch.batchNumber, batch.purchaseRate, batch.supplierId]).toEqual([6, line.batchNumber, 20, sup!.id]);

    const tx = await stockTx(p.id);
    expect(tx).toHaveLength(txBefore.length + 1); // exactly one new movement, nothing reversed
    expect(tx[tx.length - 1]).toMatchObject({ type: "PURCHASE", quantity: 6, quantityIn: 6, balanceAfter: 6, batchId: batch.id });
    for (const t of txBefore) expect(tx.find((x) => x.id === t.id)).toBeTruthy();

    const purchase = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect([purchase.totalAmount, purchase.subtotal, purchase.paidAmount, purchase.invoiceNo]).toEqual([320, 320, 0, null]);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: sup!.id } })).dueAmount).toBe(320);
  });

  it("adds several medicines, edits and removes in one amendment, with correct stock per line", async () => {
    await asAdmin();
    const { p, a, b } = await base();
    const [ia, ib] = await items(p.id);
    const n1 = await newLine("Multi1", { quantity: 3, purchaseRate: 10 }); // 30
    const n2 = await newLine("Multi2", { quantity: 4, freeQuantity: 1, purchaseRate: 5 }); // 20, 5 units
    const { prev, res } = await amendNow(p.id, {
      add: [n1.line, n2.line],
      edit: [{ purchaseItemId: ia.id, quantity: 12 }], // +2 units, +20
      remove: [ib.id], // -5 units, -100
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(prev.body.plan.header.after.totalAmount).toBe(170);
    expect(prev.body.plan.header.difference.total).toBe(-30);
    const rows = await items(p.id);
    expect(rows.map((r) => r.id)).toContain(ia.id);
    expect(rows.map((r) => r.id)).not.toContain(ib.id);
    expect(rows).toHaveLength(3);
    const batchA = await db.medicineBatch.findFirstOrThrow({ where: { medicineId: a.id } });
    const batchB = await db.medicineBatch.findFirstOrThrow({ where: { medicineId: b.id } });
    expect([batchA.quantity, batchB.quantity]).toEqual([12, 0]);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: n2.m.id } })).quantity).toBe(5);
    const tx = await stockTx(p.id);
    expect(tx.filter((t) => t.reference?.includes("amended")).map((t) => [t.type, t.quantity].join(":")).sort()).toEqual(["ADJUSTMENT:-5", "PURCHASE:2", "PURCHASE:3", "PURCHASE:5"]);
    const purchase = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect(purchase.totalAmount).toBe(170); // 120 (A) + 30 + 20
  });

  it("an edit that changes nothing about stock identity or quantity moves no stock", async () => {
    await asAdmin();
    const { p } = await base();
    const [ia] = await items(p.id);
    const txBefore = await stockTx(p.id);
    const { res } = await amendNow(p.id, { edit: [{ purchaseItemId: ia.id, purchaseRate: 11 }] });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(await stockTx(p.id)).toHaveLength(txBefore.length);
    const row = (await items(p.id))[0];
    expect([row.id, row.purchaseRate, row.amount]).toEqual([ia.id, 11, 110]);
    // sole-owner batch whose rate still equals this line's record follows (compare-and-swap)
    expect(row.batch.purchaseRate).toBe(11);
  });
});

describe("amend: preflight", () => {
  it("reports eligibility, revision and per-line facts", async () => {
    await asAdmin();
    const { p } = await base();
    const pre = await preflight(p.id);
    expect(pre.status).toBe(200);
    expect(pre.body).toMatchObject({ eligible: true, blockers: [], requiresCashConfirmation: false });
    expect(pre.body.revision).toMatch(/^r1:[0-9a-f]{64}$/);
    expect(pre.body.lines).toHaveLength(2);
    expect(pre.body.lines.every((l: { removable: boolean }) => l.removable)).toBe(true);
    const prev = await preview(p.id, { remove: [pre.body.lines[0].purchaseItemId] });
    expect(prev.status).toBe(200);
    expect(prev.body.impactToken).toMatch(/^i1:/);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(0); // preview writes nothing
  });
});
