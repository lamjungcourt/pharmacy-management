// Stock side of purchases (shared by create and edit): resolves each line to the
// existing Medicine, adds the quantity to the matching batch (or creates it) and
// computes line/total amounts in paisa. Money side lives in supplier-ledger.ts.
import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { fromPaisa, parseAmount, toPaisa } from "./money";
import type { PurchaseLineInput } from "./validation/purchase";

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
};

/** One discount for the whole purchase invoice (entered as % or as an amount), and
 * whether to round the payable total to the nearest rupee. */
export type InvoiceTerms = {
  discountPercent?: number | null;
  discountAmount?: number | null;
  roundOff?: boolean;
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
  let vatP = 0;
  const base = lines.map((l, i) => {
    const grossP = l.quantity * toPaisa(l.purchaseRate);
    const discP = toPaisa(l.discount);
    const vP = toPaisa(l.vat);
    if (discP > grossP) throw httpError(400, `Line ${i + 1}: discount cannot be more than the line amount`);
    const sellingRate = l.sellingRate === undefined || l.sellingRate === null || l.sellingRate === "" ? l.purchaseRate : parseAmount(l.sellingRate, `Line ${i + 1} sellingRate`, { allowZero: true });
    subtotalP += grossP;
    lineDiscountP += discP;
    vatP += vP;
    return { line: l, sellingRate, grossP, discP, vP };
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
  const shares = base.map(() => 0);
  if (invoiceDiscP > 0 && eligibleP > 0) {
    const raw = base.map((b) => ((b.grossP - b.discP) * invoiceDiscP) / eligibleP);
    let given = 0;
    raw.forEach((r, i) => { shares[i] = Math.floor(r); given += shares[i]; });
    const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (let k = 0; given < invoiceDiscP && k < order.length; k++) { shares[order[k].i] += 1; given += 1; }
  }

  const computed = base.map((b, i) => ({ line: b.line, sellingRate: b.sellingRate, discountP: b.discP + shares[i], amountP: b.grossP - b.discP - shares[i] + b.vP }));
  const linesTotalP = computed.reduce((s, c) => s + c.amountP, 0);
  const roundingP = terms.roundOff ? Math.round(linesTotalP / 100) * 100 - linesTotalP : 0;
  const totalP = linesTotalP + roundingP;
  return {
    computed,
    subtotal: fromPaisa(subtotalP),
    discountAmount: fromPaisa(lineDiscountP + invoiceDiscP),
    invoiceDiscount: fromPaisa(invoiceDiscP),
    discountPercent,
    vatAmount: fromPaisa(vatP),
    roundOff: !!terms.roundOff,
    roundingAmount: fromPaisa(roundingP),
    totalAmount: fromPaisa(totalP),
  };
}

/** Add each line's stock to its batch (creating the batch when new). */
export async function applyPurchaseStock(tx: Tx, lines: PurchaseLineInput[], supplierId: number | null, pharmacyId: number, terms: InvoiceTerms = {}): Promise<{ prepared: PreparedLine[]; totals: ReturnType<typeof computePurchaseTotals> }> {
  const totals = computePurchaseTotals(lines, terms);
  const prepared: PreparedLine[] = [];
  for (const { line, sellingRate, amountP, discountP } of totals.computed) {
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
      vat: line.vat,
      amount: fromPaisa(amountP),
      ccRate: line.ccRate ?? null,
      mrp: line.mrp ?? null,
    });
  }
  return { prepared, totals };
}
