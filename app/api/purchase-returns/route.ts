import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireTenant } from "@/lib/tenant";
import { nextDocNumber } from "@/lib/doc-sequence";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { purchaseReturnInput } from "@/lib/validation/purchase";
import { formatDocNo, lockSupplier, purchaseRef, rebalanceSupplier, releasePaymentAllocationsNewestFirst } from "@/lib/supplier-ledger";
import { fromPaisa, toPaisa } from "@/lib/money";

export async function GET() {
  try {
    const { db } = await requireTenant({ perm: ["purchaseReturns", "view"] });
    const returns = await db.purchaseReturn.findMany({
      include: {
        supplier: true,
        purchase: { select: { id: true, invoiceNo: true, purchaseDate: true } },
        createdBy: { select: { name: true } },
        items: { include: { medicine: true, batch: true } },
      },
      orderBy: { id: "desc" },
      take: 200,
    });
    return NextResponse.json(returns);
  } catch (e) {
    return apiError(e);
  }
}

type ReturnLine = {
  medicineId: number;
  batchId: number;
  purchaseItemId: number | null;
  quantity: number;
  purchaseRate: number;
  unitCredit: number | null;
  amountP: number;
};

// Return stock to a supplier.
//  * Normal case: `purchaseId` + lines from that purchase. Credit = the purchase
//    line's net amount per paid unit (discount and VAT included); free units carry
//    no credit. The supplier is always the purchase's supplier.
//  * Stock that never came through a purchase in this app (seeded/legacy batches):
//    no purchaseId; the batch's supplier and current purchase rate are used.
// The credit reduces what is owed for that purchase first; if the purchase was
// already paid, the freed payment money moves on FIFO or becomes supplier advance.
export async function POST(req: Request) {
  try {
    const session = await requireTenant({ perm: ["purchaseReturns", "add"] });
    const db = session.db;
    requireJson(req);
    const b = parseOrThrow(purchaseReturnInput, await readJson(req));

    const result = await db.$transaction(
      async (tx: Prisma.TransactionClient) => {
        let supplierId: number | null = null;
        let purchase: Prisma.PurchaseGetPayload<{ include: { items: true } }> | null = null;

        if (b.purchaseId != null) {
          const head = await tx.purchase.findUnique({ where: { id: b.purchaseId }, select: { supplierId: true } });
          if (!head) throw httpError(404, "Purchase not found");
          if (head.supplierId == null) throw httpError(400, "That purchase has no supplier to return goods to");
          supplierId = head.supplierId;
          if (b.supplierId != null && b.supplierId !== supplierId) throw httpError(400, "That purchase belongs to a different supplier");
          await lockSupplier(tx, supplierId);
          purchase = await tx.purchase.findUniqueOrThrow({ where: { id: b.purchaseId }, include: { items: true } });
          if (purchase.status === "CANCELLED") throw httpError(409, "That purchase was voided");
        } else {
          // Unlinked return — only for stock that was never purchased through the app.
          const batches = await tx.medicineBatch.findMany({ where: { id: { in: b.items.map((i) => i.batchId) } }, include: { purchaseItems: { select: { id: true } } } });
          for (const batch of batches) {
            if (batch.purchaseItems.length) throw httpError(400, `Batch ${batch.batchNumber} was purchased through the app — select the purchase it came from`);
          }
          const supplierIds = new Set(batches.map((x) => x.supplierId));
          if (supplierIds.size > 1) throw httpError(400, "All returned batches must come from the same supplier");
          supplierId = batches[0]?.supplierId ?? null;
          if (b.supplierId != null && supplierId != null && b.supplierId !== supplierId) throw httpError(400, "Those batches came from a different supplier");
          if (supplierId == null && b.supplierId != null) supplierId = b.supplierId;
          if (supplierId != null) await lockSupplier(tx, supplierId);
        }

        // Quantities already returned per purchase line (for limits and credit caps).
        const prior = purchase
          ? await tx.purchaseReturnItem.findMany({ where: { purchaseItemId: { in: purchase.items.map((i) => i.id) } }, select: { purchaseItemId: true, quantity: true, amount: true } })
          : [];
        const pending = new Map<number, { qty: number; creditP: number }>();
        const lines: ReturnLine[] = [];

        for (const [idx, line] of b.items.entries()) {
          const batch = await tx.medicineBatch.findUnique({ where: { id: line.batchId } });
          if (!batch) throw httpError(400, `Line ${idx + 1}: batch not found`);
          if (batch.medicineId !== line.medicineId) throw httpError(400, `Line ${idx + 1}: batch does not belong to that medicine`);
          if (line.quantity > batch.quantity) throw httpError(400, `Invalid return quantity for batch ${batch.batchNumber} (only ${batch.quantity} in stock)`);

          if (purchase) {
            const candidates = purchase.items.filter((pi) => (line.purchaseItemId ? pi.id === line.purchaseItemId : pi.batchId === line.batchId));
            if (candidates.length !== 1 || candidates[0].batchId !== line.batchId) {
              throw httpError(400, `Line ${idx + 1}: that batch is not a single line of ${purchaseRef(purchase)}${candidates.length > 1 ? " — pick the purchase line" : ""}`);
            }
            const pi = candidates[0];
            const before = prior.filter((r) => r.purchaseItemId === pi.id);
            const prev = pending.get(pi.id) ?? { qty: 0, creditP: 0 };
            const returnedQty = before.reduce((s, r) => s + r.quantity, 0) + prev.qty;
            const creditedP = before.reduce((s, r) => s + toPaisa(r.amount), 0) + prev.creditP;
            const maxQty = pi.quantity + pi.freeQuantity - returnedQty;
            if (line.quantity > maxQty) throw httpError(400, `Line ${idx + 1}: only ${maxQty} more unit(s) of batch ${batch.batchNumber} can be returned against this purchase`);
            const unitCreditP = pi.quantity > 0 ? toPaisa(pi.amount) / pi.quantity : 0;
            const amountP = Math.max(0, Math.min(Math.round(unitCreditP * line.quantity), toPaisa(pi.amount) - creditedP));
            pending.set(pi.id, { qty: prev.qty + line.quantity, creditP: prev.creditP + amountP });
            lines.push({ medicineId: line.medicineId, batchId: batch.id, purchaseItemId: pi.id, quantity: line.quantity, purchaseRate: pi.purchaseRate, unitCredit: fromPaisa(Math.round(unitCreditP)), amountP });
          } else {
            const amountP = line.quantity * toPaisa(batch.purchaseRate);
            lines.push({ medicineId: line.medicineId, batchId: batch.id, purchaseItemId: null, quantity: line.quantity, purchaseRate: batch.purchaseRate, unitCredit: batch.purchaseRate, amountP });
          }
        }

        const totalP = lines.reduce((s, l) => s + l.amountP, 0);
        const pharmacyId = session.pharmacyId;
        // PRN number from this pharmacy's own series (never reused).
        const returnNo = formatDocNo("PRN", await nextDocNumber(tx, pharmacyId, "PRN"));
        const created = await tx.purchaseReturn.create({
          data: {
            pharmacyId,
            returnNo,
            supplierId,
            purchaseId: purchase?.id ?? null,
            reason: b.reason,
            totalAmount: fromPaisa(totalP),
            createdById: session.id,
            items: {
              create: lines.map((l) => ({
                pharmacyId, medicineId: l.medicineId, batchId: l.batchId, purchaseItemId: l.purchaseItemId, quantity: l.quantity,
                purchaseRate: l.purchaseRate, unitCredit: l.unitCredit, amount: fromPaisa(l.amountP),
              })),
            },
          },
        });

        for (const l of lines) {
          const updated = await tx.medicineBatch.update({ where: { id: l.batchId }, data: { quantity: { decrement: l.quantity } } });
          if (updated.quantity < 0) throw httpError(409, "Stock changed while saving — please try again");
          await tx.stockTransaction.create({
            data: {
              pharmacyId, medicineId: l.medicineId, batchId: l.batchId, type: "PURCHASE_RETURN", quantity: -l.quantity, quantityOut: l.quantity,
              balanceAfter: updated.quantity, reference: `Purchase Return ${returnNo}`,
              supplierId: supplierId ?? undefined, purchaseId: purchase?.id, userId: session.id,
            },
          });
        }

        if (supplierId != null) {
          if (purchase) {
            // The return credit takes priority on its own purchase: free up payment
            // allocations by however much the purchase would otherwise be over-settled.
            const fresh = await tx.purchase.findUniqueOrThrow({ where: { id: purchase.id } });
            const outstandingP = toPaisa(fresh.totalAmount) - toPaisa(fresh.paidAmount) - toPaisa(fresh.returnedAmount);
            if (totalP > outstandingP) await releasePaymentAllocationsNewestFirst(tx, purchase.id, totalP - Math.max(0, outstandingP));
          }
          await rebalanceSupplier(tx, supplierId);
        }
        return created.id;
      },
      { timeout: 30_000 }
    );

    const purchaseReturn = await db.purchaseReturn.findUniqueOrThrow({
      where: { id: result },
      include: { items: { include: { medicine: true, batch: true } }, supplier: true, purchase: true, allocations: { where: { releasedAt: null } } },
    });
    return NextResponse.json(purchaseReturn, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
