import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { apiError } from "@/lib/api-error";
import { requirePermission } from "@/lib/authz";
import type { Prisma } from "@prisma/client";

export async function GET() {
  try {
    await requirePermission("purchaseReturns", "view");
    const returns = await db.purchaseReturn.findMany({
      include: {
        supplier: true,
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

export async function POST(req: Request) {
  try {
    await requirePermission("purchaseReturns", "add");
    const b = await req.json();
    const items = (b.items ?? []) as { medicineId: number; batchId: number; quantity: number }[];
    if (!items.length) throw new Error("Add at least one item to return");

    const result = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      let totalAmount = 0;
      let supplierId: number | null = b.supplierId ? Number(b.supplierId) : null;
      const createItems: any[] = [];

      for (const line of items) {
        const batchId = Number(line.batchId);
        if (!Number.isInteger(batchId) || batchId <= 0) throw new Error("Invalid batch");
        const batch = await tx.medicineBatch.findUnique({ where: { id: batchId } });
        if (!batch) throw new Error("Batch not found");
        const qty = Number(line.quantity);
        // Reject non-finite/non-integer/non-positive quantities explicitly — NaN fails both `qty<=0`
        // and `qty>batch.quantity` (NaN comparisons are always false), so the old check silently let
        // a NaN quantity through and corrupt the stock decrement and the money totals.
        if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
          throw new Error(`Invalid return quantity for batch ${batch.batchNumber}`);
        }
        // Default the return's supplier to the batch's supplier if none was chosen explicitly.
        if (!supplierId && batch.supplierId) supplierId = batch.supplierId;
        const amount = qty * batch.purchaseRate;
        totalAmount += amount;
        // Derive medicineId from the batch record itself rather than trusting the client's `medicineId`
        // field — a crafted request could otherwise send a real batchId alongside an unrelated
        // medicineId, correctly decrementing the right batch's stock while recording the return under
        // the wrong medicine (a reporting/data-integrity corruption, not just a display glitch).
        createItems.push({
          medicineId: batch.medicineId,
          batchId: batch.id,
          quantity: qty,
          purchaseRate: batch.purchaseRate,
          amount,
        });
        // Atomic, race-safe stock decrement — see the matching comment in app/api/sales/route.ts.
        // Comparing against the batch's CURRENT quantity (re-checked at write time) is the correct,
        // self-cumulative guard here: it can never let total returns exceed total ever purchased,
        // because every successful return has already reduced this same column.
        const dec = await tx.medicineBatch.updateMany({
          where: { id: batch.id, quantity: { gte: qty } },
          data: { quantity: { decrement: qty } },
        });
        if (dec.count === 0) throw new Error(`Cannot return ${qty} of batch ${batch.batchNumber} — only ${batch.quantity} currently in stock.`);
        await tx.stockTransaction.create({
          data: { batchId: batch.id, type: "PURCHASE_RETURN", quantity: -qty, reference: "Purchase Return" },
        });
      }

      const purchaseReturn = await tx.purchaseReturn.create({
        data: {
          supplierId: supplierId ?? undefined,
          reason: b.reason || undefined,
          totalAmount,
          items: { create: createItems },
        },
        include: { items: { include: { medicine: true, batch: true } }, supplier: true },
      });

      if (supplierId) {
        // Returning stock reduces what the shop owes that supplier.
        await tx.supplier.update({ where: { id: supplierId }, data: { dueAmount: { decrement: totalAmount } } });
      }

      return purchaseReturn;
    });

    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
