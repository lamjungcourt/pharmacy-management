import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { parseAmount, toPaisa } from "@/lib/money";
import { audit } from "@/lib/audit";
import { getPharmacyProfile } from "@/lib/pharmacy-profile";

const input = z.object({
  sellingRate: z.unknown().optional(),
  mrp: z.unknown().optional(),
  reason: z.string({ required_error: "A reason is required" }).trim().min(3, "Give a reason (at least 3 characters)").max(300),
});

// RC3: correct a batch's selling price and/or MRP (Pharmacy Admin, reason required,
// audited). Only FUTURE sales use the new price — every sale already made keeps the rate
// stored on its own invoice line, so no historical transaction changes.
export async function PATCH(req: Request, { params }: { params: Promise<{ id: string; batchId: string }> }) {
  try {
    const session = await requireTenant({ admin: true });
    requireJson(req);
    const { id, batchId } = await params;
    const b = parseOrThrow(input, await readJson(req));
    const result = await session.db.$transaction(async (tx) => {
      const batch = await tx.medicineBatch.findFirst({ where: { id: Number(batchId), medicineId: Number(id) }, include: { medicine: { select: { name: true } } } });
      if (!batch) throw httpError(404, "Batch not found");
      const sellingRate = b.sellingRate === undefined || b.sellingRate === "" ? batch.sellingRate : parseAmount(b.sellingRate, "Selling price");
      const mrp = b.mrp === undefined ? batch.mrp : b.mrp === null || b.mrp === "" ? null : parseAmount(b.mrp, "MRP");
      const settings = await getPharmacyProfile(tx, session.pharmacyId);
      if ((settings?.enforceMrpCeiling ?? true) && mrp != null && toPaisa(sellingRate) > toPaisa(mrp)) {
        throw httpError(400, `Selling price Rs. ${sellingRate.toFixed(2)} cannot be above the MRP Rs. ${mrp.toFixed(2)}`);
      }
      if (toPaisa(sellingRate) === toPaisa(batch.sellingRate) && (mrp == null ? batch.mrp == null : batch.mrp != null && toPaisa(mrp) === toPaisa(batch.mrp))) {
        throw httpError(400, "Nothing to change");
      }
      const updated = await tx.medicineBatch.update({ where: { id: batch.id }, data: { sellingRate, mrp } });
      await audit(tx, {
        pharmacyId: session.pharmacyId,
        actor: { id: session.id, username: session.username, role: session.role },
        category: "BUSINESS",
        action: "BATCH_PRICE_CHANGED",
        entity: "MedicineBatch",
        entityId: batch.id,
        reason: b.reason,
        metadata: { medicine: batch.medicine.name, batchNumber: batch.batchNumber, before: { sellingRate: batch.sellingRate, mrp: batch.mrp }, after: { sellingRate, mrp } },
        request: req,
      });
      return updated;
    });
    return NextResponse.json(result);
  } catch (e) {
    return apiError(e);
  }
}
