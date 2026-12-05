import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { audit } from "@/lib/audit";

const input = z.object({
  medicineIds: z.array(z.coerce.number().int().positive()).min(1, "Select at least one medicine").max(500),
  // true = VAT exempt, false = VAT applicable, null = not classified
  vatExempt: z.union([z.boolean(), z.null()]),
  reason: z.string({ required_error: "A reason is required" }).trim().min(3, "Give a reason (at least 3 characters)").max(300),
});

// RC3.1: classify several medicines at once (Pharmacy Admin, reason required). Every
// medicine whose class changes gets its own audit entry. Only FUTURE sales use the new
// class — every bill keeps the VAT class it was sold with.
export async function POST(req: Request) {
  try {
    const session = await requireTenant({ admin: true });
    requireJson(req);
    const b = parseOrThrow(input, await readJson(req));
    const ids = [...new Set(b.medicineIds)];
    const result = await session.db.$transaction(async (tx) => {
      const meds = await tx.medicine.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, vatExempt: true } });
      if (meds.length !== ids.length) throw httpError(404, "Some of the selected medicines were not found");
      let changed = 0;
      for (const m of meds) {
        if (m.vatExempt === b.vatExempt) continue;
        await tx.medicine.update({ where: { id: m.id }, data: { vatExempt: b.vatExempt } });
        await audit(tx, {
          pharmacyId: session.pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS",
          action: "MEDICINE_VAT_STATUS_CHANGED", entity: "Medicine", entityId: m.id, reason: b.reason,
          metadata: { medicine: m.name, vatExempt: { before: m.vatExempt, after: b.vatExempt }, bulk: true }, request: req,
        });
        changed++;
      }
      return { selected: meds.length, changed };
    });
    return NextResponse.json(result);
  } catch (e) {
    return apiError(e);
  }
}
