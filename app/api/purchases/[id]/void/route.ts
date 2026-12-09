import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { voidInput } from "@/lib/validation/supplier";
import { lockSupplier, purchaseRef, rebalanceSupplier, releasePurchaseAllocations } from "@/lib/supplier-ledger";
import { fromPaisa, toPaisa } from "@/lib/money";
import { assertPurchaseDateOpen } from "@/lib/period-lock";

// Void a purchase (with a reason). Blocked if any of its stock has already moved on
// or if it has returns. Money already paid against it is NOT lost: it is released and
// re-applied FIFO to the supplier's other open purchases, and any remainder becomes
// supplier advance (approved decision D4 — no refund workflow in this phase).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true });
    const db = session.db;
    requireJson(req);
    const purchaseId = Number((await params).id);
    if (!Number.isInteger(purchaseId) || purchaseId <= 0) throw httpError(400, "Invalid purchase");
    const { reason } = parseOrThrow(voidInput, await readJson(req));

    const result = await db.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const head = await tx.purchase.findUnique({ where: { id: purchaseId }, select: { supplierId: true } });
        if (!head) throw httpError(404, "Purchase not found");
        if (head.supplierId != null) await lockSupplier(tx, head.supplierId);
        const purchase = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { items: true } });
        if (purchase.status === "CANCELLED") throw httpError(409, "This purchase is already voided");
        // RC3.2 VAT period lock: a purchase in a filed VAT period cannot be voided.
        await assertPurchaseDateOpen(tx, session.pharmacyId, purchase.purchaseDate, "Voiding this purchase");
        if ((await tx.purchaseReturn.count({ where: { purchaseId } })) > 0) {
          throw httpError(409, "This purchase has returns recorded against it and can't be voided");
        }
        for (const item of purchase.items) {
          const qty = item.quantity + item.freeQuantity;
          const batch = await tx.medicineBatch.findUnique({ where: { id: item.batchId } });
          if (!batch || batch.quantity - qty < 0) {
            throw httpError(409, "Cannot void: some of this purchase's stock has already been sold, returned, or moved.");
          }
        }
        for (const item of purchase.items) {
          const qty = item.quantity + item.freeQuantity;
          const after = await tx.medicineBatch.update({ where: { id: item.batchId }, data: { quantity: { decrement: qty } } });
          await tx.stockTransaction.create({
            data: {
              pharmacyId: session.pharmacyId, medicineId: item.medicineId, batchId: item.batchId, type: "ADJUSTMENT", quantity: -qty, quantityOut: qty,
              balanceAfter: after.quantity, reference: `Void of ${purchaseRef(purchase)}`,
              supplierId: purchase.supplierId ?? undefined, purchaseId: purchase.id, userId: session.id,
            },
          });
        }
        const paidBeforeP = toPaisa(purchase.paidAmount);
        await tx.purchase.update({
          where: { id: purchaseId },
          data: { status: "CANCELLED", cancelledAt: new Date(), cancelledById: session.id, cancelReason: reason },
        });
        let balance = null;
        if (purchase.supplierId != null) {
          await releasePurchaseAllocations(tx, purchaseId);
          balance = await rebalanceSupplier(tx, purchase.supplierId);
        }
        const voided = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId } });
        return { purchase: voided, releasedPayments: purchase.supplierId != null ? fromPaisa(paidBeforeP) : 0, supplierBalance: balance };
      },
      { timeout: 30_000 }
    );
    return NextResponse.json({ ok: true, ...result });
  } catch (e) {
    return apiError(e);
  }
}
