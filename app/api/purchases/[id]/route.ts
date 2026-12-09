import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireTenant } from "@/lib/tenant";
import { getPharmacyProfile } from "@/lib/pharmacy-profile";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { optionalText, parseBusinessDate, parseOrThrow, positiveId } from "@/lib/validation/common";
import { invoiceTermsShape, purchaseLineInput } from "@/lib/validation/purchase";
import { applyPurchaseStock } from "@/lib/purchase-service";
import { lockSupplier, purchaseRef, rebalanceSupplier } from "@/lib/supplier-ledger";
import { fromPaisa, toPaisa } from "@/lib/money";
import { z } from "zod";
import { audit } from "@/lib/audit";
import { assertPurchaseDateOpen, getVatLock, isInLockedPeriod, vatLockError } from "@/lib/period-lock";

function purchaseIdFrom(id: string) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid purchase");
  return n;
}

// Single purchase, fully expanded — backs the printable Purchase Invoice and the
// "click a purchase -> full detail" navigation, including how it was settled.
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db, pharmacyId } = await requireTenant({ perm: ["purchases", "view"] });
    const purchase = await db.purchase.findUnique({
      where: { id: purchaseIdFrom((await params).id) },
      include: {
        supplier: true,
        createdBy: { select: { id: true, name: true } },
        cancelledBy: { select: { id: true, name: true } },
        items: { include: { medicine: true, batch: true } },
        payments: { include: { createdBy: { select: { name: true } } }, orderBy: { id: "asc" } },
        allocations: {
          include: {
            payment: { select: { id: true, paymentNo: true, source: true, method: true, reference: true, paidDate: true, status: true } },
            purchaseReturn: { select: { id: true, returnNo: true, returnDate: true } },
          },
          orderBy: { id: "asc" },
        },
        returns: { include: { items: true, createdBy: { select: { name: true } } }, orderBy: { id: "asc" } },
      },
    });
    if (!purchase) throw httpError(404, "Purchase not found");
    const settings = await getPharmacyProfile(db, pharmacyId);
    const dueAmount = fromPaisa(Math.max(0, toPaisa(purchase.totalAmount) - toPaisa(purchase.paidAmount) - toPaisa(purchase.returnedAmount)));
    return NextResponse.json({ purchase: { ...purchase, dueAmount }, settings });
  } catch (e) {
    return apiError(e);
  }
}

const purchaseEditInput = z.object({
  invoiceNo: optionalText(100).optional(),
  notes: optionalText(2000).optional(),
  invoiceFileUrl: z.union([z.string(), z.null()]).optional(),
  invoiceFileName: optionalText(255).optional(),
  creditDueDate: z.union([z.string().regex(/^\d{4}-\d{2}-\d{2}/, "creditDueDate must be a date"), z.null(), z.literal("")]).optional(),
  // Financial fields — only while the purchase has no later payments, advance
  // applied or returns (approved decision D5). Otherwise: void and re-enter.
  supplierId: z.union([positiveId, z.null(), z.literal("")]).optional(),
  purchaseDate: z.unknown().optional(),
  items: z.array(purchaseLineInput).min(1, "Add at least one item").max(500).optional(),
  paidAmount: z.unknown().optional(),
  paymentType: z.unknown().optional(),
  // Invoice-level discount / rounding; when lines are edited without these, the
  // purchase keeps its own discount (% or amount) and rounding setting.
  discountPercent: invoiceTermsShape.discountPercent,
  discountAmount: invoiceTermsShape.discountAmount,
  roundOff: z.boolean().optional(),
  landedCharges: invoiceTermsShape.landedCharges,
  // RC3: a reason is recorded in the audit trail for every edit (optional for text-only edits).
  reason: optionalText(500).optional(),
});

// Editing a purchase. Text fields can always be edited. Lines / supplier / date can
// only change while nothing else depends on the purchase; the stock effect of the
// old lines is reversed with ADJUSTMENT entries (history is never deleted).
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true });
    const db = session.db;
    requireJson(req);
    const purchaseId = purchaseIdFrom((await params).id);
    const raw = await readJson<Record<string, unknown>>(req);
    const b = parseOrThrow(purchaseEditInput, raw);

    const result = await db.$transaction(
      async (tx: Prisma.TransactionClient) => {
        const existing = await tx.purchase.findUnique({ where: { id: purchaseId }, include: { items: true } });
        if (!existing) throw httpError(404, "Purchase not found");
        if (existing.supplierId != null) await lockSupplier(tx, existing.supplierId);
        if (existing.status === "CANCELLED") throw httpError(409, "This purchase was voided and cannot be edited");

        const newSupplierId = b.supplierId === undefined ? existing.supplierId : b.supplierId ? Number(b.supplierId) : null;
        const supplierChanged = newSupplierId !== existing.supplierId;
        const financial = b.items !== undefined || supplierChanged || b.purchaseDate !== undefined;

        // RC3.2 VAT period lock. A purchase in a locked period keeps its financial record and its
        // vendor invoice number; text-only edits (notes, attached scan, credit due date) are fine.
        const vatLock = await getVatLock(tx, session.pharmacyId, { share: true });
        const inLockedPeriod = isInLockedPeriod(vatLock, existing.purchaseDate);
        if (inLockedPeriod && financial) throw vatLockError(vatLock!, "Editing the lines, supplier or date");
        if (inLockedPeriod && b.invoiceNo !== undefined && (b.invoiceNo ?? null) !== (existing.invoiceNo ?? null)) {
          throw vatLockError(vatLock!, "Changing the vendor invoice number");
        }
        // Moving a purchase INTO a locked period (back-dating) is blocked as well.
        if (financial && b.purchaseDate !== undefined) {
          await assertPurchaseDateOpen(tx, session.pharmacyId, parseBusinessDate(b.purchaseDate, "purchaseDate"), "Moving this purchase to that date");
        }

        if (b.paidAmount !== undefined && toPaisa(Number(b.paidAmount)) !== toPaisa(existing.paidAmount)) {
          throw httpError(409, "Payments can't be changed by editing the purchase — record or void a supplier payment instead");
        }
        if (b.paymentType !== undefined && b.paymentType !== existing.paymentType) {
          throw httpError(409, "The payment type can't be changed after the purchase is recorded");
        }

        const data: Prisma.PurchaseUpdateInput = {};
        if (b.invoiceNo !== undefined) data.invoiceNo = b.invoiceNo;
        if (b.notes !== undefined) data.notes = b.notes;
        if (b.invoiceFileUrl !== undefined) data.invoiceFileUrl = b.invoiceFileUrl || null;
        if (b.invoiceFileName !== undefined) data.invoiceFileName = b.invoiceFileName;
        if (b.creditDueDate !== undefined) data.creditDueDate = b.creditDueDate ? new Date(b.creditDueDate) : null;

        if (financial) {
          const [returns, allocations] = await Promise.all([
            tx.purchaseReturn.count({ where: { purchaseId } }),
            tx.supplierPaymentAllocation.findMany({ where: { purchaseId, releasedAt: null }, include: { payment: { select: { source: true, purchaseId: true } } } }),
          ]);
          if (returns > 0) throw httpError(409, "This purchase has returns — void and re-enter it instead of editing its lines");
          const foreign = allocations.filter((a) => !(a.payment && a.payment.source === "PURCHASE_UPFRONT" && a.payment.purchaseId === purchaseId));
          if (foreign.length) {
            throw httpError(409, "Later payments or supplier advance have already been applied to this purchase — void and re-enter it instead");
          }
          if (supplierChanged && allocations.length) {
            throw httpError(409, "The supplier can't be changed after money has been paid against this purchase");
          }
          if (supplierChanged && newSupplierId != null) {
            await lockSupplier(tx, newSupplierId);
            const s = await tx.supplier.findUniqueOrThrow({ where: { id: newSupplierId } });
            if (!s.isActive) throw httpError(409, "That supplier is archived and cannot receive purchases");
          }
          if (newSupplierId == null && toPaisa(existing.paidAmount) !== toPaisa(existing.totalAmount)) {
            throw httpError(400, "A credit or part-paid purchase needs a supplier");
          }
          if (b.purchaseDate !== undefined) data.purchaseDate = parseBusinessDate(b.purchaseDate, "purchaseDate");
          if (supplierChanged) data.supplier = newSupplierId == null ? { disconnect: true } : { connect: { id: newSupplierId } };

          if (b.items !== undefined) {
            // 1. reverse the stock effect of every existing line (history kept).
            for (const old of existing.items) {
              const qty = old.quantity + old.freeQuantity;
              const batch = await tx.medicineBatch.findUnique({ where: { id: old.batchId } });
              if (!batch || batch.quantity - qty < 0) {
                throw httpError(409, `Cannot edit: reversing batch "${batch?.batchNumber ?? old.batchId}" would make stock negative (some of it has already been sold or moved).`);
              }
              const after = await tx.medicineBatch.update({ where: { id: batch.id }, data: { quantity: { decrement: qty } } });
              await tx.stockTransaction.create({
                data: {
                  pharmacyId: session.pharmacyId, medicineId: old.medicineId, batchId: old.batchId, type: "ADJUSTMENT", quantity: -qty, quantityOut: qty,
                  balanceAfter: after.quantity, reference: `Edit of ${purchaseRef(existing)} (old lines reversed)`,
                  supplierId: existing.supplierId ?? undefined, purchaseId, userId: session.id,
                },
              });
            }
            await tx.purchaseItem.deleteMany({ where: { purchaseId } });
            // 2. apply the new lines.
            const sent = (k: string) => Object.prototype.hasOwnProperty.call(raw, k);
            const landedCharges = sent("landedCharges") ? b.landedCharges : existing.landedCharges;
            const terms = sent("discountPercent") || sent("discountAmount") || sent("roundOff")
              ? { discountPercent: b.discountPercent ?? null, discountAmount: b.discountAmount ?? null, roundOff: !!b.roundOff, landedCharges }
              : {
                  discountPercent: existing.discountPercent,
                  discountAmount: existing.discountPercent == null && existing.invoiceDiscount > 0 ? existing.invoiceDiscount : null,
                  roundOff: existing.roundOff,
                  landedCharges,
                };
            const { prepared, totals } = await applyPurchaseStock(tx, b.items, newSupplierId, session.pharmacyId, terms);
            const upfrontP = allocations.reduce((s, a) => s + toPaisa(a.amount), 0);
            if (toPaisa(totals.totalAmount) < upfrontP) {
              throw httpError(409, `The new total (${totals.totalAmount.toFixed(2)}) is less than the ${fromPaisa(upfrontP).toFixed(2)} already paid — void the up-front payment first`);
            }
            if (newSupplierId == null && toPaisa(totals.totalAmount) !== toPaisa(existing.paidAmount)) {
              throw httpError(400, "A purchase without a supplier must stay fully paid");
            }
            data.subtotal = totals.subtotal;
            data.discountAmount = totals.discountAmount;
            data.invoiceDiscount = totals.invoiceDiscount;
            data.discountPercent = totals.discountPercent;
            data.roundOff = totals.roundOff;
            data.roundingAmount = totals.roundingAmount;
            data.vatAmount = totals.vatAmount;
            data.landedCharges = totals.landedCharges;
            data.totalAmount = totals.totalAmount;
            if (newSupplierId == null) data.paidAmount = totals.totalAmount;
            data.items = { create: prepared.map(({ batchQuantityAfter, ...item }) => ({ ...item, pharmacyId: session.pharmacyId })) };
            for (const line of prepared) {
              const qtyIn = line.quantity + line.freeQuantity;
              await tx.stockTransaction.create({
                data: {
                  pharmacyId: session.pharmacyId, medicineId: line.medicineId, batchId: line.batchId, type: "PURCHASE", quantity: qtyIn, quantityIn: qtyIn,
                  balanceAfter: line.batchQuantityAfter, reference: `${purchaseRef(existing)} (edited)`,
                  supplierId: newSupplierId ?? undefined, purchaseId, userId: session.id,
                },
              });
            }
          }
        }

        await tx.purchase.update({ where: { id: purchaseId }, data });
        if (financial) {
          if (existing.supplierId != null) await rebalanceSupplier(tx, existing.supplierId);
          if (supplierChanged && newSupplierId != null) await rebalanceSupplier(tx, newSupplierId);
        }
        // RC3: every edit of a recorded purchase is audited with the before / after figures.
        const after = await tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { items: true } });
        const brief = (p: typeof existing) => ({
          supplierId: p.supplierId, invoiceNo: p.invoiceNo, purchaseDate: p.purchaseDate, subtotal: p.subtotal, discountAmount: p.discountAmount,
          vatAmount: p.vatAmount, landedCharges: p.landedCharges, totalAmount: p.totalAmount, notes: p.notes, creditDueDate: p.creditDueDate,
          items: p.items.map((i) => ({ medicineId: i.medicineId, batchId: i.batchId, quantity: i.quantity, freeQuantity: i.freeQuantity, purchaseRate: i.purchaseRate, sellingRate: i.sellingRate, discount: i.discount, vat: i.vat, vatRate: i.vatRate, amount: i.amount })),
        });
        await audit(tx, {
          pharmacyId: session.pharmacyId,
          actor: { id: session.id, username: session.username, role: session.role },
          category: "BUSINESS",
          action: financial ? "PURCHASE_EDITED" : "PURCHASE_DETAILS_EDITED",
          entity: "Purchase",
          entityId: purchaseId,
          reason: b.reason ?? null,
          metadata: JSON.parse(JSON.stringify({ before: brief(existing), after: brief(after) })),
          request: req,
        });
        return tx.purchase.findUniqueOrThrow({ where: { id: purchaseId }, include: { items: { include: { medicine: true, batch: true } }, supplier: true } });
      },
      { timeout: 30_000 }
    );
    return NextResponse.json(result);
  } catch (e) {
    return apiError(e);
  }
}

// Purchases are voided with a reason (POST /api/purchases/[id]/void), never deleted.
export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ admin: true });
    purchaseIdFrom((await params).id);
    throw httpError(405, "Purchases can't be deleted. Void the purchase with a reason instead (POST /api/purchases/[id]/void).");
  } catch (e) {
    return apiError(e);
  }
}
