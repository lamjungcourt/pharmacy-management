import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { apiError } from "@/lib/api-error";
import { requirePermission, omitCostFields, canSeeProfit } from "@/lib/authz";
import type { Prisma } from "@prisma/client";

export async function GET() {
  try {
    const ctx = await requirePermission("returns", "view");
    const returns = await db.return.findMany({
      include: {
        sale: { select: { invoiceNo: true } },
        items: { include: { saleItem: { include: { medicine: true, batch: true } } } },
      },
      orderBy: { id: "desc" },
      take: 200,
    });
    // Sale items / batches carry buy rates — only send them to users allowed to see cost data.
    return NextResponse.json(canSeeProfit(ctx.permissions) ? returns : omitCostFields(returns));
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req: Request) {
  try {
    await requirePermission("returns", "add");
    const b = await req.json();
    if (!b.invoiceNo) {
      const e = new Error("An invoice number is required") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    if (!Array.isArray(b.items) || b.items.length === 0) {
      const e = new Error("At least one return line is required") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    const sale = await db.sale.findFirst({
      where: { invoiceNo: b.invoiceNo },
      include: { items: true },
    });
    if (!sale) {
      const e = new Error("Invoice not found") as Error & { status?: number };
      e.status = 404;
      throw e;
    }
    if (sale.cancelled) {
      const e = new Error("This sale has been cancelled and cannot be returned against.") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    let result;
    try {
      result = await db.$transaction(
        async (tx: Prisma.TransactionClient) => {
          let totalAmount = 0;
          const items: { saleItemId: number; quantity: number; amount: number }[] = [];
          for (const line of b.items as { saleItemId: number; quantity: number }[]) {
            const saleItemId = Number(line.saleItemId);
            if (!Number.isInteger(saleItemId) || saleItemId <= 0) throw new Error("Invalid sale item");
            const saleItem = sale.items.find((i: any) => i.id === saleItemId);
            if (!saleItem) throw new Error("Sale item not found on this invoice");
            const qty = Number(line.quantity);
            if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
              throw new Error(`Invalid return quantity for item #${saleItem.id}`);
            }
            // Cumulative check: compare against what's ACTUALLY still returnable (original sold
            // quantity minus everything already returned against this sale item), not just the
            // original sold quantity. Without this, returning 6 of 10 and then separately returning
            // another 5 of the same 10 would both "look" valid in isolation but total 11 > 10 sold.
            const already = await tx.returnItem.aggregate({
              where: { saleItemId: saleItem.id },
              _sum: { quantity: true },
            });
            const returnedSoFar = already._sum.quantity ?? 0;
            const remaining = saleItem.quantity - returnedSoFar;
            if (qty > remaining) {
              throw new Error(
                `Cannot return ${qty} of item #${saleItem.id} — only ${remaining} unit(s) remaining to return ` +
                  `(already returned ${returnedSoFar} of ${saleItem.quantity} originally sold).`
              );
            }
            const amount = qty * saleItem.sellingRate;
            totalAmount += amount;
            items.push({ saleItemId: saleItem.id, quantity: qty, amount });
            await tx.medicineBatch.update({ where: { id: saleItem.batchId }, data: { quantity: { increment: qty } } });
            await tx.stockTransaction.create({
              data: { batchId: saleItem.batchId, type: "RETURN", quantity: qty, reference: sale.invoiceNo },
            });
          }
          return tx.return.create({
            data: { saleId: sale.id, reason: b.reason || undefined, totalAmount, items: { create: items } },
            include: { items: { include: { saleItem: { include: { medicine: true } } } } },
          });
        },
        // Serializable: the "how much has already been returned" read and this return's insert must be
        // atomic together, or two concurrent return requests against the same sale item could each read
        // "nothing returned yet" and both be approved, together exceeding what was actually sold.
        { isolationLevel: "Serializable" }
      );
    } catch (e) {
      const err = e as Error & { status?: number };
      if (err.status) throw err; // our own business-rule error — pass through with its real message/status
      const conflict = new Error(
        "This return conflicted with another update happening at the same time. Please try again."
      ) as Error & { status?: number };
      conflict.status = 409;
      throw conflict;
    }
    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
