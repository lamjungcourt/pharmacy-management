// VAT summary for a period (RC3) — output VAT on sales less returns, input VAT on
// purchases less purchase returns, and reconciliation checks that every stored bill adds
// up. Uses only stored figures; nothing is recalculated from today's settings.
//
//  * Sales: voided sales are excluded (same as the other reports). RC3 sales use their
//    stored taxable / exempt split; older sales: taxable = subtotal − discount when they
//    carried VAT, otherwise non-taxable (RC2 applied one rate to the whole bill).
//  * Returns: by return date, using the VAT stored on the return; returns recorded before
//    RC3 use their share of the bill VAT (value x bill VAT / bill total).
//  * Purchases (not voided): input VAT = stored line VAT; purchase returns reduce it in
//    proportion to the returned line value.
import type { Prisma, PrismaClient } from "@prisma/client";
import { fromPaisa, toPaisa } from "./money";
import { noVatValueOf } from "./vat";

type Client = PrismaClient | Prisma.TransactionClient;

export async function vatSummary(db: Client, from: Date, to: Date) {
  const sales = await db.sale.findMany({ where: { cancelled: false, saleDate: { gte: from, lte: to } }, include: { items: true } });
  const returns = await db.return.findMany({ where: { returnDate: { gte: from, lte: to }, sale: { cancelled: false } }, include: { sale: { select: { tax: true, total: true, invoiceNo: true } }, items: { select: { vatAmount: true, amount: true } } }, orderBy: [{ returnDate: "asc" }, { id: "asc" }] });
  const purchases = await db.purchase.findMany({ where: { status: { not: "CANCELLED" }, purchaseDate: { gte: from, lte: to } }, include: { items: true } });
  const pReturns = await db.purchaseReturn.findMany({ where: { returnDate: { gte: from, lte: to }, purchase: { status: { not: "CANCELLED" } } }, include: { items: { include: { purchaseItem: { select: { vat: true, amount: true } } } } } });

  let salesTaxableP = 0, salesNonTaxableP = 0, salesExemptP = 0, salesNoVatP = 0, salesVatP = 0, salesTotalP = 0;
  // RC3.1: one row per bill, so the summary can be traced back to individual invoices.
  const invoices: { saleId: number; invoiceNo: string; date: string; vatRate: number | null; taxable: number; exempt: number; noVat: number; vat: number; total: number }[] = [];
  const mismatches: { kind: string; id: number; ref: string; detail: string }[] = [];
  const byRate = new Map<string, { rate: number | null; bills: number; taxableP: number; vatP: number }>();
  for (const s of sales) {
    const vatP = toPaisa(s.tax);
    const netP = toPaisa(s.subtotal) - toPaisa(s.discount);
    const taxableP = s.taxableAmount != null ? toPaisa(s.taxableAmount) : vatP > 0 ? netP : 0;
    // RC3.1: exempt medicines vs. VAT-applicable medicines sold without VAT. Bills from before
    // RC3 cannot be split: their whole non-VAT value is reported as "without VAT".
    const nv = noVatValueOf(s);
    const exP = nv == null ? 0 : toPaisa(s.exemptAmount ?? 0);
    const noVP = nv == null ? (vatP > 0 ? 0 : netP) : toPaisa(nv);
    const nonTaxP = exP + noVP;
    salesTaxableP += taxableP;
    salesNonTaxableP += nonTaxP;
    salesExemptP += exP;
    salesNoVatP += noVP;
    invoices.push({ saleId: s.id, invoiceNo: s.invoiceNo, date: s.saleDate.toISOString(), vatRate: s.vatRate, taxable: fromPaisa(taxableP), exempt: fromPaisa(exP), noVat: fromPaisa(noVP), vat: fromPaisa(vatP), total: fromPaisa(toPaisa(s.total)) });
    salesVatP += vatP;
    salesTotalP += toPaisa(s.total);
    const k = s.vatRate == null ? "pre-RC3" : String(s.vatRate);
    const row = byRate.get(k) ?? { rate: s.vatRate, bills: 0, taxableP: 0, vatP: 0 };
    row.bills += 1; row.taxableP += taxableP; row.vatP += vatP;
    byRate.set(k, row);
    // ---- reconciliation (RC3 bills carry everything needed to prove they add up)
    if (s.vatRate != null) {
      const itemsVatP = s.items.reduce((t, i) => t + toPaisa(i.vatAmount ?? 0), 0);
      const itemsGrossP = s.items.reduce((t, i) => t + toPaisa(i.amount), 0);
      const itemsDiscP = s.items.reduce((t, i) => t + toPaisa(i.discount), 0);
      const expectTotalP = netP + (s.vatMode === "INCLUSIVE" ? 0 : vatP);
      if (itemsVatP !== vatP) mismatches.push({ kind: "SALE", id: s.id, ref: s.invoiceNo, detail: `line VAT ${fromPaisa(itemsVatP)} ≠ bill VAT ${s.tax}` });
      if (itemsGrossP !== toPaisa(s.subtotal)) mismatches.push({ kind: "SALE", id: s.id, ref: s.invoiceNo, detail: `lines ${fromPaisa(itemsGrossP)} ≠ subtotal ${s.subtotal}` });
      if (itemsDiscP !== toPaisa(s.discount)) mismatches.push({ kind: "SALE", id: s.id, ref: s.invoiceNo, detail: `line discounts ${fromPaisa(itemsDiscP)} ≠ bill discount ${s.discount}` });
      if (expectTotalP !== toPaisa(s.total)) mismatches.push({ kind: "SALE", id: s.id, ref: s.invoiceNo, detail: `subtotal − discount${s.vatMode === "INCLUSIVE" ? "" : " + VAT"} = ${fromPaisa(expectTotalP)} ≠ total ${s.total}` });
      // Independent of the stored taxable / exempt fields: rebuilt from the invoice lines.
      const lineNet = (i: (typeof s.items)[number]) => toPaisa(i.amount) - toPaisa(i.discount);
      const exemptFromLinesP = s.items.filter((i) => i.vatExempt === true).reduce((t, i) => t + lineNet(i), 0);
      const taxableFromLinesP = s.vatRate > 0 ? s.items.filter((i) => i.vatExempt !== true).reduce((t, i) => t + lineNet(i), 0) - (s.vatMode === "INCLUSIVE" ? vatP : 0) : 0;
      if (exemptFromLinesP !== toPaisa(s.exemptAmount ?? 0)) mismatches.push({ kind: "SALE", id: s.id, ref: s.invoiceNo, detail: `exempt lines ${fromPaisa(exemptFromLinesP)} ≠ stored exempt ${s.exemptAmount}` });
      if (taxableFromLinesP !== taxableP) mismatches.push({ kind: "SALE", id: s.id, ref: s.invoiceNo, detail: `taxable lines ${fromPaisa(taxableFromLinesP)} ≠ stored taxable ${s.taxableAmount}` });
      if (s.items.some((i) => i.vatExempt === true && toPaisa(i.vatAmount ?? 0) !== 0)) mismatches.push({ kind: "SALE", id: s.id, ref: s.invoiceNo, detail: "VAT charged on an exempt medicine" });
    }
  }

  let returnsValueP = 0, returnsVatP = 0;
  const returnRows: { returnId: number; returnNo: string | null; invoiceNo: string; date: string; value: number; vat: number }[] = [];
  for (const r of returns) {
    const valueP = toPaisa(r.totalAmount);
    const vatP = r.vatAmount != null ? toPaisa(r.vatAmount) : toPaisa(r.sale.total) > 0 ? Math.round((valueP * toPaisa(r.sale.tax)) / toPaisa(r.sale.total)) : 0;
    returnsValueP += valueP;
    returnsVatP += vatP;
    // RC3.1: per-medicine return VAT must add up to the return's VAT.
    if (r.items.every((i) => i.vatAmount != null)) {
      const linesVatP = r.items.reduce((t, i) => t + toPaisa(i.vatAmount ?? 0), 0);
      if (linesVatP !== vatP) mismatches.push({ kind: "RETURN", id: r.id, ref: r.returnNo ?? `#${r.id}`, detail: `medicine VAT ${fromPaisa(linesVatP)} ≠ return VAT ${fromPaisa(vatP)}` });
    }
    returnRows.push({ returnId: r.id, returnNo: r.returnNo, invoiceNo: r.sale.invoiceNo, date: r.returnDate.toISOString(), value: fromPaisa(valueP), vat: fromPaisa(vatP) });
  }

  let purchTaxableP = 0, purchNonTaxP = 0, purchVatP = 0;
  for (const p of purchases) {
    let linesVatP = 0;
    for (const i of p.items) {
      const vP = toPaisa(i.vat);
      const netP = toPaisa(i.amount) - vP;
      linesVatP += vP;
      if (vP > 0) purchTaxableP += netP;
      else purchNonTaxP += netP;
    }
    purchVatP += toPaisa(p.vatAmount);
    if (linesVatP !== toPaisa(p.vatAmount)) mismatches.push({ kind: "PURCHASE", id: p.id, ref: p.invoiceNo ?? `#${p.id}`, detail: `line VAT ${fromPaisa(linesVatP)} ≠ purchase VAT ${p.vatAmount}` });
  }
  let pReturnVatP = 0, pReturnValueP = 0;
  for (const r of pReturns) {
    pReturnValueP += toPaisa(r.totalAmount);
    for (const it of r.items) {
      const pi = it.purchaseItem;
      if (pi && toPaisa(pi.amount) > 0) pReturnVatP += Math.round((toPaisa(it.amount) * toPaisa(pi.vat)) / toPaisa(pi.amount));
    }
  }

  const netOutputP = salesVatP - returnsVatP;
  const netInputP = purchVatP - pReturnVatP;
  return {
    from: from.toISOString(),
    to: to.toISOString(),
    sales: {
      bills: sales.length,
      taxableValue: fromPaisa(salesTaxableP),
      nonTaxableValue: fromPaisa(salesNonTaxableP),
      exemptValue: fromPaisa(salesExemptP),
      noVatValue: fromPaisa(salesNoVatP),
      vat: fromPaisa(salesVatP),
      total: fromPaisa(salesTotalP),
      byRate: [...byRate.values()].map((r) => ({ rate: r.rate, bills: r.bills, taxableValue: fromPaisa(r.taxableP), vat: fromPaisa(r.vatP) })),
    },
    salesReturns: { count: returns.length, value: fromPaisa(returnsValueP), vat: fromPaisa(returnsVatP), returns: returnRows },
    invoices,
    outputVat: fromPaisa(netOutputP),
    purchases: { count: purchases.length, taxableValue: fromPaisa(purchTaxableP), nonTaxableValue: fromPaisa(purchNonTaxP), vat: fromPaisa(purchVatP) },
    purchaseReturns: { count: pReturns.length, value: fromPaisa(pReturnValueP), vat: fromPaisa(pReturnVatP) },
    inputVat: fromPaisa(netInputP),
    vatPayable: fromPaisa(netOutputP - netInputP),
    reconciliation: { salesChecked: sales.filter((s) => s.vatRate != null).length, preRc3Sales: sales.filter((s) => s.vatRate == null).length, purchasesChecked: purchases.length, mismatches },
  };
}
