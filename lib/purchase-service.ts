// Stock side of purchases (shared by create and edit): resolves each line to the
// existing Medicine, adds the quantity to the matching batch (or creates it) and
// computes line/total amounts in paisa. Money side lives in supplier-ledger.ts.
import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { fromPaisa, parseAmount, toPaisa } from "./money";
import type { PurchaseLineInput } from "./validation/purchase";
import { allocate } from "./vat";
import { landedUnitCosts } from "./pricing";

type Tx = Prisma.TransactionClient;

export type PreparedLine = {
  medicineId: number;
  batchId: number;
  batchQuantityAfter: number;
  quantity: number;
  freeQuantity: number;
  purchaseRate: number;
  sellingRate: number;
  discount: number;
  vat: number;
  amount: number;
  ccRate: number | null;
  mrp: number | null;
  vatRate: number | null;
  landedUnitCost: number;
};

/** One discount for the whole purchase invoice (entered as % or as an amount), and
 * whether to round the payable total to the nearest rupee. */
export type InvoiceTerms = {
  discountPercent?: number | null;
  discountAmount?: number | null;
  roundOff?: boolean;
  landedCharges?: number | null;
};

/** Validate amounts and compute totals without touching the database.
 *
 * Without invoice terms this is exactly the previous calculation (line discount + line
 * VAT). With an invoice-level discount:
 *   eligible   = sum of (qty x rate − line discount)   (before VAT; free units cost 0)
 *   discount   = eligible x % / 100 (or the amount entered), 0 <= discount <= eligible
 *   each line's "discount" gets its share (by line value, largest-remainder in paisa),
 *   so line amounts stay net and returns keep crediting the net rate per paid unit.
 *   total      = sum of line amounts (+ VAT) [+ rounding to the nearest rupee]
 */
export function computePurchaseTotals(lines: PurchaseLineInput[], terms: InvoiceTerms = {}) {
  let subtotalP = 0;
  let lineDiscountP = 0;
  const base = lines.map((l, i) => {
    const grossP = l.quantity * toPaisa(l.purchaseRate);
    const discP = toPaisa(l.discount);
    if (discP > grossP) throw httpError(400, `Line ${i + 1}: discount cannot be more than the line amount`);
    const sellingRate = l.sellingRate === undefined || l.sellingRate === null || l.sellingRate === "" ? l.purchaseRate : parseAmount(l.sellingRate, `Line ${i + 1} sellingRate`, { allowZero: true });
    subtotalP += grossP;
    lineDiscountP += discP;
    return { line: l, sellingRate, grossP, discP };
  });

  // ---- invoice-level discount
  const eligibleP = subtotalP - lineDiscountP;
  const hasPct = terms.discountPercent !== undefined && terms.discountPercent !== null;
  const hasAmt = terms.discountAmount !== undefined && terms.discountAmount !== null;
  let invoiceDiscP = 0;
  let discountPercent: number | null = null;
  if (hasPct || (hasAmt && toPaisa(terms.discountAmount!) > 0)) {
    if (lineDiscountP > 0) throw httpError(400, "Use either line discounts or one invoice discount, not both");
    if (hasPct) {
      const pct = Number(terms.discountPercent);
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) throw httpError(400, "Discount % must be between 0 and 100");
      invoiceDiscP = Math.round((eligibleP * pct) / 100);
      discountPercent = Math.round(pct * 10000) / 10000;
      if (hasAmt && Math.abs(toPaisa(terms.discountAmount!) - invoiceDiscP) > 1) {
        throw httpError(400, `Discount amount ${fromPaisa(toPaisa(terms.discountAmount!)).toFixed(2)} does not match ${pct}% of ${fromPaisa(eligibleP).toFixed(2)} (= ${fromPaisa(invoiceDiscP).toFixed(2)}) — enter one of them`);
      }
    } else {
      invoiceDiscP = toPaisa(terms.discountAmount!);
    }
    if (invoiceDiscP < 0) throw httpError(400, "Discount cannot be negative");
    if (invoiceDiscP > eligibleP) throw httpError(400, `Discount (${fromPaisa(invoiceDiscP).toFixed(2)}) cannot be more than the purchase amount (${fromPaisa(eligibleP).toFixed(2)})`);
  }
  // Spread it over the lines in proportion to their value (exact in paisa).
  const shares = invoiceDiscP > 0 && eligibleP > 0 ? allocate(invoiceDiscP, base.map((b) => b.grossP - b.discP)) : base.map(() => 0);

  // ---- VAT. RC3: with a VAT % the VAT is calculated on the value AFTER every discount
  // (line discount and the line's share of the invoice discount), rounded per line.
  // Without a VAT %, the VAT amount entered is used unchanged (pre-RC3 behaviour).
  let vatP = 0;
  const computed = base.map((b, i) => {
    const netExVatP = b.grossP - b.discP - shares[i];
    const pct = b.line.vatPercent ?? null;
    const vP = pct != null ? Math.round((netExVatP * pct) / 100) : toPaisa(b.line.vat);
    vatP += vP;
    return { line: b.line, sellingRate: b.sellingRate, discountP: b.discP + shares[i], netExVatP, vatP: vP, vatRate: pct, amountP: netExVatP + vP };
  });
  const chargesP = toPaisa(terms.landedCharges ?? 0);
  const landed = landedUnitCosts(computed.map((c) => ({ netExVatP: c.netExVatP, units: c.line.quantity + c.line.freeQuantity })), chargesP);
  const linesTotalP = computed.reduce((s, c) => s + c.amountP, 0);
  const roundingP = terms.roundOff ? Math.round(linesTotalP / 100) * 100 - linesTotalP : 0;
  const totalP = linesTotalP + roundingP;
  return {
    computed: computed.map((c, i) => ({ ...c, landedUnitCost: landed[i] })),
    subtotal: fromPaisa(subtotalP),
    discountAmount: fromPaisa(lineDiscountP + invoiceDiscP),
    invoiceDiscount: fromPaisa(invoiceDiscP),
    discountPercent,
    vatAmount: fromPaisa(vatP),
    taxableAmount: fromPaisa(computed.reduce((s, c) => s + (c.vatP > 0 ? c.netExVatP : 0), 0)),
    landedCharges: fromPaisa(chargesP),
    roundOff: !!terms.roundOff,
    roundingAmount: fromPaisa(roundingP),
    totalAmount: fromPaisa(totalP),
  };
}

/** Add each line's stock to its batch (creating the batch when new). */
export async function applyPurchaseStock(tx: Tx, lines: PurchaseLineInput[], supplierId: number | null, pharmacyId: number, terms: InvoiceTerms = {}): Promise<{ prepared: PreparedLine[]; totals: ReturnType<typeof computePurchaseTotals> }> {
  const totals = computePurchaseTotals(lines, terms);
  const prepared: PreparedLine[] = [];
  const settings = await tx.pharmacy.findUnique({ where: { id: pharmacyId }, select: { enforceMrpCeiling: true } });
  for (const [i, { line, sellingRate, amountP, discountP, vatP, vatRate, landedUnitCost }] of totals.computed.entries()) {
    // MRP ceiling (RC3): the selling price may not be above the MRP printed on the pack.
    if ((settings?.enforceMrpCeiling ?? true) && line.mrp != null && toPaisa(sellingRate) > toPaisa(line.mrp)) {
      throw httpError(400, `Line ${i + 1}: selling price ${sellingRate.toFixed(2)} cannot be above the MRP ${line.mrp.toFixed(2)}`);
    }
    // Always resolve to the existing Medicine record by id — never create a
    // second, disconnected medicine here.
    const med = await tx.medicine.findFirst({ where: { id: line.medicineId, pharmacyId } });
    if (!med) throw httpError(400, "Medicine not found");
    const incoming = line.quantity + line.freeQuantity;
    const existing = await tx.medicineBatch.findUnique({ where: { medicineId_batchNumber: { medicineId: med.id, batchNumber: line.batchNumber } } });
    const batch = existing
      ? await tx.medicineBatch.update({
          // Same medicine + batch number already exists: add to it rather than creating
          // a duplicate batch record, and refresh its current rates.
          where: { id: existing.id },
          data: {
            quantity: { increment: incoming },
            purchaseRate: line.purchaseRate,
            sellingRate,
            expiryDate: new Date(line.expiryDate),
            supplierId: supplierId ?? existing.supplierId,
            landedCost: landedUnitCost,
            // MRP only changes when this purchase gives one (never guessed).
            ...(line.mrp != null ? { mrp: line.mrp } : {}),
          },
        })
      : await tx.medicineBatch.create({
          data: {
            pharmacyId,
            medicineId: med.id,
            batchNumber: line.batchNumber,
            quantity: incoming,
            purchaseRate: line.purchaseRate,
            sellingRate,
            expiryDate: new Date(line.expiryDate),
            supplierId,
            mrp: line.mrp ?? null,
            landedCost: landedUnitCost,
          },
        });
    prepared.push({
      medicineId: med.id,
      batchId: batch.id,
      batchQuantityAfter: batch.quantity,
      quantity: line.quantity,
      freeQuantity: line.freeQuantity,
      purchaseRate: line.purchaseRate,
      sellingRate,
      discount: fromPaisa(discountP),
      vat: fromPaisa(vatP),
      amount: fromPaisa(amountP),
      ccRate: line.ccRate ?? null,
      mrp: line.mrp ?? null,
      vatRate,
      landedUnitCost,
    });
  }
  return { prepared, totals };
}
