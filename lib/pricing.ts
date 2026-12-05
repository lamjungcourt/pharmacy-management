// Pricing & costing helpers (RC3). Pure functions in paisa.
//
//  * Landed cost per unit = (line value excluding VAT, after discounts + this line's
//    share of the purchase's extra charges) / (paid + free units). Free units therefore
//    lower the unit cost. Input VAT is excluded (it is claimable, not a cost).
//  * Average cost of a medicine = weighted average of the landed cost of the stock that
//    is ON HAND now (each batch's landed cost, or its buy rate for stock bought before
//    RC3). Computed on demand, so editing or voiding a purchase can never leave a stale
//    moving average behind, and nothing historical is rewritten.
//  * Margin %  = (selling − cost) / selling x 100   (share of the selling price)
//    Markup %  = (selling − cost) / cost    x 100   (on top of the cost)
import { allocate } from "./vat";
import { fromPaisa, toPaisa } from "./money";

export function marginPercent(selling: number, cost: number): number | null {
  const s = toPaisa(selling);
  if (s <= 0) return null;
  return Math.round(((s - toPaisa(cost)) * 10000) / s) / 100;
}

export function markupPercent(selling: number, cost: number): number | null {
  const c = toPaisa(cost);
  if (c <= 0) return null;
  return Math.round(((toPaisa(selling) - c) * 10000) / c) / 100;
}

/**
 * Landed unit cost of each purchase line.
 * `lines[i].netExVatP` = qty x rate − all discounts on the line (paisa, VAT excluded).
 * Unit costs are rounded to the paisa.
 */
export function landedUnitCosts(lines: { netExVatP: number; units: number }[], chargesP: number): number[] {
  const shares = allocate(chargesP, lines.map((l) => Math.max(0, l.netExVatP)));
  return lines.map((l, i) => (l.units > 0 ? fromPaisa(Math.round((l.netExVatP + shares[i]) / l.units)) : 0));
}

/** Weighted average cost of on-hand stock (null when nothing is in stock). */
export function averageCost(batches: { quantity: number; landedCost: number | null; purchaseRate: number }[]): number | null {
  let qty = 0;
  let valueP = 0;
  for (const b of batches) {
    if (b.quantity <= 0) continue;
    qty += b.quantity;
    valueP += b.quantity * toPaisa(b.landedCost ?? b.purchaseRate);
  }
  return qty > 0 ? fromPaisa(Math.round(valueP / qty)) : null;
}
