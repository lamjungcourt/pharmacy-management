import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { parseForFinalize } from "@/lib/purchase-drafts";
import { marginPercent, markupPercent } from "@/lib/pricing";
import { toPaisa } from "@/lib/money";

// Preview Invoice: validates the purchase with the real rules and returns the server's
// figures (line VAT, discount shares, landed cost, totals) WITHOUT saving anything.
export async function POST(req: Request) {
  try {
    const { db, pharmacyId } = await requireTenant({ perm: ["purchases", "add"] });
    requireJson(req);
    const data = await readJson<Record<string, unknown>>(req);
    const { b, checked } = parseForFinalize(data && typeof data === "object" ? data : {}, "preview-only-key");
    const [meds, supplier, settings, dup] = await Promise.all([
      db.medicine.findMany({ where: { id: { in: b.items.map((i) => i.medicineId) } }, select: { id: true, name: true, strength: true } }),
      b.supplierId ? db.supplier.findUnique({ where: { id: b.supplierId }, select: { id: true, name: true, isActive: true } }) : null,
      db.pharmacy.findUnique({ where: { id: pharmacyId }, select: { enforceMrpCeiling: true } }),
      b.invoiceNo && b.supplierId ? db.purchase.findFirst({ where: { supplierId: b.supplierId, invoiceNo: b.invoiceNo }, select: { id: true } }) : null,
    ]);
    const name = new Map(meds.map((m) => [m.id, `${m.name}${m.strength ? ` ${m.strength}` : ""}`]));
    const warnings: string[] = [];
    if (dup) warnings.push(`Invoice ${b.invoiceNo} is already recorded for this supplier — finalizing will be refused`);
    if (b.supplierId && !supplier) warnings.push("The selected supplier was not found");
    if (supplier && !supplier.isActive) warnings.push("The selected supplier is archived");
    const lines = checked.totals.computed.map((c, i) => {
      const mrpOver = c.line.mrp != null && toPaisa(c.sellingRate) > toPaisa(c.line.mrp);
      if (mrpOver) warnings.push(`Line ${i + 1}: selling price is above the MRP${settings?.enforceMrpCeiling ?? true ? " — finalizing will be refused" : ""}`);
      if (!name.has(c.line.medicineId)) warnings.push(`Line ${i + 1}: medicine not found`);
      return {
        medicine: name.get(c.line.medicineId) ?? `#${c.line.medicineId}`, batchNumber: c.line.batchNumber, expiryDate: c.line.expiryDate,
        quantity: c.line.quantity, freeQuantity: c.line.freeQuantity, purchaseRate: c.line.purchaseRate, sellingRate: c.sellingRate, mrp: c.line.mrp,
        discount: c.discountP / 100, vatRate: c.vatRate, vat: c.vatP / 100, amount: c.amountP / 100, landedUnitCost: c.landedUnitCost,
        margin: marginPercent(c.sellingRate, c.landedUnitCost), markup: markupPercent(c.sellingRate, c.landedUnitCost),
      };
    });
    const { computed: _c, ...totals } = checked.totals;
    return NextResponse.json({ supplier: supplier?.name ?? null, invoiceNo: b.invoiceNo, purchaseDate: checked.purchaseDate, paymentType: b.paymentType, paidAmount: b.paidAmount, lines, totals, warnings });
  } catch (e) {
    return apiError(e);
  }
}
