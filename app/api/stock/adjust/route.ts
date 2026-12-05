import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import type { Prisma } from "@prisma/client";

// Manual stock adjustment. Needs the "stock: edit" permission (Pharmacy Admins always;
// cashiers only when the admin grants it — it is OFF by default).
// * a reason is mandatory
// * the batch change, the stock-history row and the audit record are one transaction
// * stock can never go negative (checked atomically in the UPDATE itself)
// * the batch must belong to the signed-in pharmacy (tenant-scoped client + DB guard)
export async function POST(req: Request) {
  try {
    const session = await requireTenant({ perm: ["stock", "edit"] });
    const db = session.db;
    const b = (await req.json()) as Record<string, unknown>;
    const batchId = Number(b.batchId);
    const delta = Number(b.delta);
    // Adjustment type defaults to ADJUSTMENT, but damaged/expired stock write-offs are
    // tracked as their own StockTransaction type so reports/history can tell them apart.
    const type = b.type === "DAMAGED" || b.type === "EXPIRED" ? b.type : "ADJUSTMENT";
    const reason = typeof b.reason === "string" ? b.reason.trim() : "";
    if (!Number.isInteger(batchId) || batchId <= 0) throw httpError(400, "batchId is required");
    if (!Number.isInteger(delta) || delta === 0) throw httpError(400, "The change must be a whole, non-zero number");
    if (reason.length < 3) throw httpError(400, "A reason (at least 3 characters) is required for a stock adjustment");
    if (reason.length > 300) throw httpError(400, "Reason is too long (max 300 characters)");

    const result = await db.$transaction(async (tx: Prisma.TransactionClient) => {
      const batch = await tx.medicineBatch.findUnique({ where: { id: batchId }, include: { medicine: { select: { name: true } } } });
      if (!batch) throw httpError(404, "Batch not found");
      // Atomic non-negative guard: only updates if the stock is still enough at write time.
      const changed = await tx.medicineBatch.updateMany({
        where: { id: batchId, quantity: { gte: delta < 0 ? -delta : 0 } },
        data: { quantity: { increment: delta } },
      });
      if (changed.count !== 1) throw httpError(400, "Adjustment would make stock negative");
      const updated = await tx.medicineBatch.findUniqueOrThrow({ where: { id: batchId } });
      await tx.stockTransaction.create({
        data: {
          pharmacyId: session.pharmacyId,
          medicineId: batch.medicineId,
          batchId,
          type,
          quantity: delta,
          quantityIn: delta > 0 ? delta : 0,
          quantityOut: delta < 0 ? -delta : 0,
          balanceAfter: updated.quantity,
          reference: reason,
          userId: session.id,
        },
      });
      await audit(tx, {
        pharmacyId: session.pharmacyId,
        actor: session,
        category: "BUSINESS",
        action: "STOCK_ADJUSTED",
        entity: "MedicineBatch",
        entityId: batchId,
        reason,
        metadata: { medicine: batch.medicine.name, batchNumber: batch.batchNumber, type, delta, before: batch.quantity, after: updated.quantity },
        request: req,
      });
      return updated;
    });
    return NextResponse.json(result);
  } catch (e) {
    return apiError(e);
  }
}
