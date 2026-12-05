// Printed customer bill (RC3.1): every figure comes from what is STORED on the sale and its
// lines — nothing is recalculated from today's settings or medicine classification — so the
// paper always matches the database. Pure (no server imports): used by the print page and
// by the tests.
import { fromPaisa, toPaisa } from "./paisa";

export type VatClass = "APPLICABLE" | "EXEMPT" | "NO_VAT";

export type InvoiceSaleInput = {
  subtotal: number;
  discount: number;
  tax: number;
  total: number;
  paid: number;
  change: number;
  vatRate?: number | null;
  vatMode?: "EXCLUSIVE" | "INCLUSIVE" | null;
  taxableAmount?: number | null;
  exemptAmount?: number | null;
  items: {
    quantity: number;
    sellingRate: number;
    amount: number;
    discount?: number | null;
    vatAmount?: number | null;
    vatExempt?: boolean | null;
    medicine: { name: string };
    batch?: { batchNumber: string; expiryDate: string } | null;
  }[];
};

export type InvoiceLine = {
  no: number;
  name: string;
  batch: string | null;
  expiry: string | null;
  quantity: number;
  unitPrice: number;
  gross: number; // qty x unit price
  discount: number; // this line's share of the bill discount
  vatClass: VatClass | null; // null on bills from before RC3
  taxable: number | null; // value VAT is charged on (excl. VAT); null when no VAT on the line
  vat: number | null; // null (not shown) for exempt / no-VAT lines
  exempt: number | null; // value of an exempt line
  total: number; // what the customer pays for the line
};

export type InvoiceView = {
  hasVatDetail: boolean; // RC3+ bill with a VAT snapshot
  vatCharged: boolean;
  vatRate: number | null;
  pricesIncludeVat: boolean;
  lines: InvoiceLine[];
  summary: {
    subtotal: number;
    discount: number;
    taxable: number;
    vatRate: number | null;
    totalVat: number;
    exempt: number;
    noVat: number; // VAT-applicable medicines on a bill without VAT
    grandTotal: number;
    paid: number;
    change: number;
  };
  /** Proof the printed lines add up to the stored bill (shown on screen if ever false). */
  check: { ok: boolean; problems: string[] };
};

export function buildInvoiceView(sale: InvoiceSaleInput): InvoiceView {
  const hasVatDetail = sale.vatRate != null;
  const inclusive = sale.vatMode === "INCLUSIVE";
  const vatCharged = hasVatDetail && (sale.vatRate ?? 0) > 0;
  const problems: string[] = [];

  let taxableP = 0, exemptP = 0, noVatP = 0, vatP = 0, totalP = 0, discP = 0, grossP = 0;
  const lines: InvoiceLine[] = sale.items.map((it, i) => {
    const g = toPaisa(it.amount);
    const d = toPaisa(it.discount ?? 0);
    const net = g - d;
    const v = toPaisa(it.vatAmount ?? 0);
    grossP += g;
    discP += d;
    if (!hasVatDetail) {
      totalP += g;
      return { no: i + 1, name: it.medicine.name, batch: it.batch?.batchNumber ?? null, expiry: it.batch?.expiryDate ?? null, quantity: it.quantity, unitPrice: it.sellingRate, gross: fromPaisa(g), discount: 0, vatClass: null, taxable: null, vat: null, exempt: null, total: fromPaisa(g) };
    }
    const cls: VatClass = it.vatExempt === true ? "EXEMPT" : vatCharged ? "APPLICABLE" : "NO_VAT";
    if (cls === "EXEMPT" && v !== 0) problems.push(`Line ${i + 1}: VAT on an exempt medicine`);
    let lineTaxableP: number | null = null;
    let lineTotalP = net;
    if (cls === "APPLICABLE") {
      lineTaxableP = inclusive ? net - v : net;
      lineTotalP = inclusive ? net : net + v;
      taxableP += lineTaxableP;
      vatP += v;
    } else if (cls === "EXEMPT") exemptP += net;
    else noVatP += net;
    totalP += lineTotalP;
    return {
      no: i + 1, name: it.medicine.name, batch: it.batch?.batchNumber ?? null, expiry: it.batch?.expiryDate ?? null,
      quantity: it.quantity, unitPrice: it.sellingRate, gross: fromPaisa(g), discount: fromPaisa(d), vatClass: cls,
      taxable: lineTaxableP == null ? null : fromPaisa(lineTaxableP), vat: cls === "APPLICABLE" ? fromPaisa(v) : null,
      exempt: cls === "EXEMPT" ? fromPaisa(net) : null, total: fromPaisa(lineTotalP),
    };
  });

  if (hasVatDetail) {
    if (grossP !== toPaisa(sale.subtotal)) problems.push(`Lines ${fromPaisa(grossP)} ≠ subtotal ${sale.subtotal}`);
    if (discP !== toPaisa(sale.discount)) problems.push(`Line discounts ${fromPaisa(discP)} ≠ bill discount ${sale.discount}`);
    if (vatP !== toPaisa(sale.tax)) problems.push(`Line VAT ${fromPaisa(vatP)} ≠ bill VAT ${sale.tax}`);
    if (taxableP !== toPaisa(sale.taxableAmount ?? 0)) problems.push(`Taxable ${fromPaisa(taxableP)} ≠ stored ${sale.taxableAmount}`);
    if (exemptP !== toPaisa(sale.exemptAmount ?? 0)) problems.push(`Exempt ${fromPaisa(exemptP)} ≠ stored ${sale.exemptAmount}`);
  }
  // Bills from before RC3 store no per-line discount / VAT: their lines show the gross only.
  if (hasVatDetail && totalP !== toPaisa(sale.total)) problems.push(`Lines add up to ${fromPaisa(totalP)} ≠ bill total ${sale.total}`);

  return {
    hasVatDetail,
    vatCharged,
    vatRate: hasVatDetail ? sale.vatRate ?? 0 : null,
    pricesIncludeVat: inclusive && vatCharged,
    lines,
    summary: {
      subtotal: sale.subtotal,
      discount: sale.discount,
      taxable: hasVatDetail ? fromPaisa(taxableP) : sale.tax > 0 ? fromPaisa(toPaisa(sale.subtotal) - toPaisa(sale.discount)) : 0,
      vatRate: hasVatDetail ? sale.vatRate ?? 0 : null,
      totalVat: sale.tax,
      exempt: fromPaisa(exemptP),
      noVat: fromPaisa(noVatP),
      grandTotal: sale.total,
      paid: sale.paid,
      change: sale.change,
    },
    check: { ok: problems.length === 0, problems },
  };
}
