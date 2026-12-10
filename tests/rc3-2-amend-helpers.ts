import { testDb as db } from "./db";
import { call, key, makeMedicine } from "./helpers";
import * as purchases from "@/app/api/purchases/route";
import * as amend from "@/app/api/purchases/[id]/amend/route";

export type Ln = { medicineId: number; batchNumber: string; quantity: number; freeQuantity?: number; purchaseRate: number; sellingRate?: number; mrp?: number; vatPercent?: number; discount?: number; expiryDate?: string };

/** Record a purchase through the real API with full control over invoice terms. */
export async function makePurchase(o: { supplierId?: number | null; lines: Ln[]; paid?: number; date?: string; invoiceNo?: string; terms?: Record<string, unknown>; paymentType?: "CASH" | "CREDIT" }) {
  const paid = o.paid ?? 0;
  const res = await call(purchases.POST, {
    body: {
      supplierId: o.supplierId ?? undefined,
      invoiceNo: o.invoiceNo,
      purchaseDate: o.date ?? "2026-10-01",
      paymentType: o.paymentType ?? (o.supplierId == null ? "CASH" : "CREDIT"),
      paidAmount: paid,
      paymentMethod: paid > 0 ? "CASH" : undefined,
      paidDate: o.date ?? "2026-10-01",
      idempotencyKey: key(),
      ...(o.terms ?? {}),
      items: o.lines.map((l) => ({ discount: 0, vat: 0, sellingRate: l.purchaseRate * 1.25, expiryDate: "2028-12-31", freeQuantity: 0, ...l })),
    },
  });
  if (res.status !== 201) throw new Error(`makePurchase failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body as { id: number };
}

export const params = (id: number) => ({ params: { id: String(id) } });
export const preflight = (id: number) => call(amend.GET, params(id));

export type Ops = { add?: unknown[]; edit?: unknown[]; remove?: number[]; invoice?: Record<string, unknown> };

export async function preview(id: number, ops: Ops, revision?: string) {
  const rev = revision ?? (await preflight(id)).body.revision;
  return call(amend.POST, { ...params(id), body: { dryRun: true, revision: rev, ...ops } });
}

/** preflight -> preview -> execute, returning every step. */
export async function amendNow(id: number, ops: Ops, extra: Record<string, unknown> = {}) {
  const pre = await preflight(id);
  const prev = await call(amend.POST, { ...params(id), body: { dryRun: true, revision: pre.body.revision, ...ops } });
  if (prev.status !== 200) return { pre, prev, res: prev };
  const res = await call(amend.POST, {
    ...params(id),
    body: { dryRun: false, revision: pre.body.revision, impactToken: prev.body.impactToken, reason: "Two items were missed on the supplier bill", idempotencyKey: key(), ...ops, ...extra },
  });
  return { pre, prev, res };
}

export async function newLine(name: string, o: Partial<Ln> = {}) {
  const m = await makeMedicine(name);
  return { m, line: { medicineId: m.id, batchNumber: `N-${Math.random().toString(36).slice(2, 8)}`, quantity: 5, freeQuantity: 0, purchaseRate: 20, sellingRate: 25, vatPercent: 0, expiryDate: "2029-06-30", ...o } };
}

export const items = (purchaseId: number) => db.purchaseItem.findMany({ where: { purchaseId }, orderBy: { id: "asc" }, include: { batch: true } });
export const stockTx = (purchaseId: number) => db.stockTransaction.findMany({ where: { purchaseId }, orderBy: { id: "asc" } });
export { amend };
