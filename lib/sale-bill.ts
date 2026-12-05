// Building the lines of a sales bill (RC3): batch choice, expiry / stock / MRP checks and
// the VAT calculation. Shared by new sales (POST /api/sales) and invoice edits
// (PUT /api/sales/[id]) so both follow exactly the same rules.
import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { fromPaisa, toPaisa } from "./money";
import { computeSaleVat, type VatBill, type VatMode } from "./vat";

type Tx = Prisma.TransactionClient;

export type BillItemInput = { medicineId: number; batchId?: number | null; quantity: number };

export type PricedLine = {
  medicineId: number;
  batchId: number;
  quantity: number;
  sellingRate: number;
  purchaseRate: number;
  /** VAT class used for the calculation. */
  vatExempt: boolean;
  /** What is stored on the invoice line: true / false, or null when an unclassified medicine was sold on a bill without VAT. */
  vatExemptRecorded: boolean | null;
  medicineName: string;
};

export type BillSettings = {
  allowExpiredSales: boolean;
  enforceMrpCeiling: boolean;
  /** RC3.1: whether this bill charges VAT (VAT on and rate > 0). */
  vatApplies?: boolean;
  /** RC3.1: what to do with a medicine whose VAT classification is not set (default BLOCK). */
  unclassifiedVatRule?: "BLOCK" | "TAXABLE" | "EXEMPT";
};

/**
 * RC3.1: the VAT class of a line. Never guessed: an unclassified medicine on a VAT bill is
 * refused (BLOCK) unless the admin chose a rule for unclassified medicines.
 */
export function resolveVatClass(medicine: { name: string; vatExempt: boolean | null }, settings: BillSettings): { calc: boolean; recorded: boolean | null } {
  if (medicine.vatExempt != null) return { calc: medicine.vatExempt, recorded: medicine.vatExempt };
  if (!settings.vatApplies) return { calc: false, recorded: null }; // no VAT on this bill: nothing to decide
  const rule = settings.unclassifiedVatRule ?? "BLOCK";
  if (rule === "TAXABLE") return { calc: false, recorded: false };
  if (rule === "EXEMPT") return { calc: true, recorded: true };
  throw httpError(409, `${medicine.name} has no VAT classification yet. A Pharmacy Admin must mark it "VAT applicable" or "VAT exempt" (Medicines page) before it can be sold on a VAT bill.`, { code: "VAT_UNCLASSIFIED" });
}

/**
 * Resolve each requested item to a batch and its price, WITHOUT changing stock.
 * `keepRates` (invoice edit): lines already on the invoice keep the rate / VAT status
 * they were sold at, so editing quantities never silently re-prices old lines.
 */
export async function priceBillItems(
  tx: Tx,
  items: BillItemInput[],
  settings: BillSettings,
  opts: { keepRates?: Map<number, { sellingRate: number; purchaseRate: number; vatExempt: boolean | null }>; availableExtra?: Map<number, number> } = {}
): Promise<PricedLine[]> {
  const out: PricedLine[] = [];
  const usedPerBatch = new Map<number, number>();
  for (const i of items) {
    const q = Number(i.quantity);
    if (!Number.isInteger(q) || q <= 0) throw httpError(400, "Quantity must be a whole number greater than zero");
    const med = await tx.medicine.findUnique({ where: { id: Number(i.medicineId) }, include: { batches: true } });
    if (!med) throw httpError(400, "Medicine not found");
    const kept = i.batchId ? opts.keepRates?.get(Number(i.batchId)) : undefined;
    if (!med.isActive && !kept) throw httpError(409, `${med.name} is archived and cannot be sold`);
    const extra = (id: number) => opts.availableExtra?.get(id) ?? 0;
    const batch = i.batchId
      ? med.batches.find((x) => x.id === Number(i.batchId))
      : med.batches.filter((x) => x.quantity + extra(x.id) > 0).sort((a, c) => a.expiryDate.getTime() - c.expiryDate.getTime())[0];
    if (!batch) throw httpError(400, `No stock for ${med.name}`);
    if (!kept && batch.expiryDate < new Date() && !settings.allowExpiredSales) throw httpError(400, `Expired batch cannot be sold: ${batch.batchNumber}`);
    const used = (usedPerBatch.get(batch.id) ?? 0) + q;
    if (batch.quantity + extra(batch.id) < used) throw httpError(400, `Insufficient stock for ${med.name}`);
    usedPerBatch.set(batch.id, used);
    const sellingRate = kept ? kept.sellingRate : batch.sellingRate;
    // MRP ceiling: never charge more than the maximum retail price printed on the pack.
    if (!kept && settings.enforceMrpCeiling && batch.mrp != null && toPaisa(sellingRate) > toPaisa(batch.mrp)) {
      throw httpError(409, `${med.name} (batch ${batch.batchNumber}): selling price Rs. ${sellingRate.toFixed(2)} is above the MRP Rs. ${batch.mrp.toFixed(2)} — correct the selling price first`);
    }
    // Lines already on an edited invoice keep the VAT class they were sold with.
    const cls = kept && kept.vatExempt != null ? { calc: kept.vatExempt, recorded: kept.vatExempt } : resolveVatClass(med, settings);
    out.push({
      medicineId: med.id,
      batchId: batch.id,
      quantity: q,
      sellingRate,
      purchaseRate: kept ? kept.purchaseRate : batch.purchaseRate,
      vatExempt: cls.calc,
      vatExemptRecorded: cls.recorded,
      medicineName: med.name,
    });
  }
  return out;
}

export function billOf(lines: PricedLine[], opts: { discount: number; vatRate: number; mode: VatMode; applyVat: boolean }): VatBill {
  const subtotalP = lines.reduce((s, l) => s + l.quantity * toPaisa(l.sellingRate), 0);
  const discountP = toPaisa(opts.discount);
  if (discountP > subtotalP) throw httpError(400, `Discount (${opts.discount.toFixed(2)}) cannot be more than the bill subtotal (${fromPaisa(subtotalP).toFixed(2)})`);
  return computeSaleVat(
    lines.map((l) => ({ quantity: l.quantity, ratePaisa: toPaisa(l.sellingRate), vatExempt: l.vatExempt })),
    { discountP, vatRate: opts.vatRate, mode: opts.mode, applyVat: opts.applyVat }
  );
}

/** SaleItem rows (without saleId) for priced lines + computed bill. */
export function saleItemRows(pharmacyId: number, lines: PricedLine[], bill: VatBill) {
  return lines.map((l, i) => ({
    pharmacyId,
    medicineId: l.medicineId,
    batchId: l.batchId,
    quantity: l.quantity,
    sellingRate: l.sellingRate,
    purchaseRate: l.purchaseRate,
    amount: fromPaisa(bill.lines[i].grossP),
    discount: fromPaisa(bill.lines[i].discountP),
    vatAmount: fromPaisa(bill.lines[i].vatP),
    vatExempt: l.vatExemptRecorded,
  }));
}
