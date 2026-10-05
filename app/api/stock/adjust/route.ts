import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { apiError } from "@/lib/api-error";
import { requirePermission } from "@/lib/authz";
import type { Prisma } from "@prisma/client";

export async function POST(req: Request) {
  try {
    await requirePermission("stock", "edit");
    const b = await req.json();
    const batchId = Number(b.batchId);
    const delta = Number(b.delta);
    if (!Number.isInteger(batchId) || batchId <= 0 || !Number.isFinite(delta) || !Number.isInteger(delta) || delta === 0) {
      const e = new Error("batchId and a non-zero whole-number delta are required") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    const result = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      const batch = await tx.medicineBatch.findUnique({ where: { id: batchId } });
      if (!batch) throw new Error("Batch not found");
      // Atomic, race-safe update: when decreasing stock, the WHERE clause's floor is re-checked by
      // Postgres at the moment of the row-locked UPDATE rather than against a stale read, so two
      // concurrent negative adjustments can't both pass a "would this go negative?" snapshot check
      // and together push the real quantity below zero.
      const updateResult = await tx.medicineBatch.updateMany({
        where: delta < 0 ? { id: batchId, quantity: { gte: -delta } } : { id: batchId },
        data: { quantity: { increment: delta } },
      });
      if (updateResult.count === 0) throw new Error("Adjustment would make stock negative");
      const updated = await tx.medicineBatch.findUniqueOrThrow({ where: { id: batchId } });
      await tx.stockTransaction.create({
        data: { batchId, type: "ADJUSTMENT", quantity: delta, reference: b.reason || "Manual adjustment" },
      });
      return updated;
    });
    return NextResponse.json(result);
  } catch (e) {
    return apiError(e);
  }
}
