// VAT for sales bills (RC3). Pure functions, everything in integer paisa.
//
// Rules (one place, used by billing, invoice edit, returns, print and reports):
//  * Line gross     = quantity x selling rate (paisa, exact).
//  * Bill discount  is taken off BEFORE VAT. It is spread over the lines in proportion
//    to their gross (largest remainder, exact to the paisa), so every line knows its
//    own net value — returns and VAT reports use those figures.
//  * VAT-exempt items never carry VAT; a bill with applyVat=false has no VAT at all.
//  * VAT is rounded ONCE per bill (not per line) and then shared over the taxable lines
//    (largest remainder), so the lines always add up exactly to the bill VAT.
//  * EXCLUSIVE (default, same as RC2): VAT = round(taxable net x rate / 100), added on top.
//    INCLUSIVE: the selling price already includes VAT; taxable value
//    = round(taxable net x 100 / (100 + rate)), VAT = taxable net − taxable value, and the
//    bill total is NOT increased.
//  * Rate comes from the pharmacy's settings at the time of the sale and is stored on the
//    sale (Sale.vatRate / vatMode), so later setting changes never alter an old bill.
import { fromPaisa, toPaisa } from "./paisa";

export type VatMode = "EXCLUSIVE" | "INCLUSIVE";

export type VatLineIn = { quantity: number; ratePaisa: number; vatExempt: boolean };

export type VatLineOut = {
  grossP: number; // qty x rate
  discountP: number; // share of the bill discount
  netP: number; // gross − discount (VAT-inclusive in INCLUSIVE mode)
  vatP: number; // VAT on this line (0 when exempt / no VAT)
  totalP: number; // what the customer pays for this line (net + VAT in EXCLUSIVE, net in INCLUSIVE)
};

export type VatBill = {
  lines: VatLineOut[];
  subtotalP: number;
  discountP: number;
  taxableP: number; // taxable value EXCLUDING VAT
  exemptP: number; // value of VAT-EXEMPT medicines (after discount)
  noVatP: number; // value of VAT-applicable medicines sold WITHOUT VAT (bill with VAT switched off / rate 0)
  vatP: number;
  totalP: number;
  vatRate: number; // rate actually applied (0 when VAT off)
  mode: VatMode;
};

/** Split `amount` over `weights` exactly (largest remainder, ties to the earlier line). */
export function allocate(amount: number, weights: number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0);
  const out = weights.map(() => 0);
  if (amount === 0 || total <= 0) return out;
  const raw = weights.map((w) => (w * amount) / total);
  let given = 0;
  raw.forEach((r, i) => {
    out[i] = Math.floor(r);
    given += out[i];
  });
  const order = raw.map((r, i) => ({ i, frac: r - Math.floor(r) })).sort((a, b) => b.frac - a.frac || a.i - b.i);
  for (let k = 0; given < amount && k < order.length; k++) {
    out[order[k].i] += 1;
    given += 1;
  }
  return out;
}

/** Validate a VAT rate (percent). */
export function isValidVatRate(rate: number) {
  return Number.isFinite(rate) && rate >= 0 && rate <= 100 && Math.round(rate * 100) === rate * 100;
}

export function computeSaleVat(lines: VatLineIn[], opts: { discountP: number; vatRate: number; mode: VatMode; applyVat: boolean }): VatBill {
  const rate = opts.applyVat ? opts.vatRate : 0;
  if (!isValidVatRate(rate)) throw new Error("VAT rate must be between 0 and 100 with at most 2 decimals");
  const gross = lines.map((l) => l.quantity * l.ratePaisa);
  const subtotalP = gross.reduce((s, g) => s + g, 0);
  if (opts.discountP < 0 || opts.discountP > subtotalP) throw new Error("Discount must be between 0 and the subtotal");
  const disc = allocate(opts.discountP, gross);
  const net = gross.map((g, i) => g - disc[i]);
  const taxableIdx = lines.map((l, i) => (!l.vatExempt && rate > 0 ? i : -1)).filter((i) => i >= 0);
  const taxableNetP = taxableIdx.reduce((s, i) => s + net[i], 0);
  // RC3.1: exempt = exempt medicines only; applicable medicines on a bill without VAT are
  // "no VAT charged", not "exempt".
  const exemptP = net.reduce((s, n, i) => s + (lines[i].vatExempt ? n : 0), 0);
  const noVatP = net.reduce((s, n, i) => s + (!lines[i].vatExempt && !taxableIdx.includes(i) ? n : 0), 0);

  let vatP = 0;
  let taxableP = 0;
  if (rate > 0 && taxableNetP > 0) {
    if (opts.mode === "INCLUSIVE") {
      taxableP = Math.round((taxableNetP * 100) / (100 + rate));
      vatP = taxableNetP - taxableP;
    } else {
      taxableP = taxableNetP;
      vatP = Math.round((taxableNetP * rate) / 100);
    }
  } else {
    taxableP = 0;
  }
  const lineVat = allocate(vatP, net.map((n, i) => (taxableIdx.includes(i) ? n : 0)));
  const out: VatLineOut[] = lines.map((_, i) => ({
    grossP: gross[i],
    discountP: disc[i],
    netP: net[i],
    vatP: lineVat[i],
    totalP: opts.mode === "INCLUSIVE" ? net[i] : net[i] + lineVat[i],
  }));
  const totalP = opts.mode === "INCLUSIVE" ? subtotalP - opts.discountP : subtotalP - opts.discountP + vatP;
  return { lines: out, subtotalP, discountP: opts.discountP, taxableP, exemptP, noVatP, vatP, totalP, vatRate: rate, mode: opts.mode };
}

/**
 * Value of returning `qty` of a sale line that has an RC3 VAT snapshot. Earlier returns
 * of the same line are passed in so the final unit gets the remainder — returning a whole
 * line in several steps always adds up exactly to that line's total and VAT.
 */
export function returnValueOfLine(line: { quantity: number; totalP: number; vatP: number }, alreadyQty: number, qty: number) {
  const upTo = (n: number, v: number) => (n >= line.quantity ? v : Math.round((v * n) / line.quantity));
  const valueP = upTo(alreadyQty + qty, line.totalP) - upTo(alreadyQty, line.totalP);
  const vatP = upTo(alreadyQty + qty, line.vatP) - upTo(alreadyQty, line.vatP);
  return { valueP, vatP };
}

/** Sale fields to store from a computed bill (Rs values). */
export function saleVatFields(bill: VatBill) {
  return {
    subtotal: fromPaisa(bill.subtotalP),
    discount: fromPaisa(bill.discountP),
    tax: fromPaisa(bill.vatP),
    total: fromPaisa(bill.totalP),
    vatRate: bill.vatRate,
    vatMode: bill.mode,
    taxableAmount: fromPaisa(bill.taxableP),
    exemptAmount: fromPaisa(bill.exemptP),
  };
}

/** RC3.1: value of applicable medicines sold without VAT on a stored bill (not a stored column). */
export function noVatValueOf(sale: { vatRate: number | null; vatMode: VatMode | null; subtotal: number; discount: number; tax: number; taxableAmount: number | null; exemptAmount: number | null }) {
  if (sale.vatRate == null) return null;
  const netP = toPaisa(sale.subtotal) - toPaisa(sale.discount);
  const vatInP = sale.vatMode === "INCLUSIVE" ? toPaisa(sale.tax) : 0;
  return fromPaisa(Math.max(0, netP - toPaisa(sale.taxableAmount ?? 0) - vatInP - toPaisa(sale.exemptAmount ?? 0)));
}
