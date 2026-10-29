import { call, key, makeMedicine } from "./helpers";
import * as purchases from "@/app/api/purchases/route";

let batchSeq = 0;

export type LineSpec = { medicineId: number; batchNumber?: string; quantity: number; freeQuantity?: number; purchaseRate: number; discount?: number; vat?: number };

/** Record a purchase through the real API. */
export async function createPurchase(opts: {
  supplierId?: number | null;
  lines?: LineSpec[];
  total?: number; // shortcut: one line of 10 units at total/10
  paid?: number;
  paymentType?: "CASH" | "CREDIT";
  method?: string;
  date?: string;
  invoiceNo?: string;
  idempotencyKey?: string;
}) {
  let lines = opts.lines;
  if (!lines) {
    const med = await makeMedicine();
    lines = [{ medicineId: med.id, quantity: 10, purchaseRate: (opts.total ?? 1000) / 10 }];
  }
  const paid = opts.paid ?? 0;
  const res = await call(purchases.POST, {
    body: {
      supplierId: opts.supplierId ?? undefined,
      invoiceNo: opts.invoiceNo,
      purchaseDate: opts.date ?? "2026-10-01",
      paymentType: opts.paymentType ?? "CREDIT",
      paidAmount: paid,
      paymentMethod: paid > 0 ? opts.method ?? "CASH" : undefined,
      paidDate: opts.date ?? "2026-10-01",
      idempotencyKey: opts.idempotencyKey ?? key(),
      items: lines.map((l) => ({
        medicineId: l.medicineId,
        batchNumber: l.batchNumber ?? `B-${++batchSeq}`,
        quantity: l.quantity,
        freeQuantity: l.freeQuantity ?? 0,
        purchaseRate: l.purchaseRate,
        sellingRate: l.purchaseRate * 1.25,
        discount: l.discount ?? 0,
        vat: l.vat ?? 0,
        expiryDate: "2028-12-31",
      })),
    },
  });
  return res;
}
