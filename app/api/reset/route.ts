import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { demoToolsDisabledResponse, demoToolsEnabled } from "@/lib/demo-tools";

// Since M1 the reset only ever deletes the CALLER'S pharmacy data (every delete below
// goes through the pharmacy-scoped client), child rows first so no foreign key is left
// dangling. Users: only non-protected accounts of this pharmacy are removed. The
// pharmacy profile is real configuration, not demo data, and is left untouched.
// Document-number sequences are kept, so INV/SPR/PRN numbers are never reused.

export async function POST(req: Request) {
  // Production refuses clearing data for everyone, administrators included (lib/demo-tools).
  if (!demoToolsEnabled()) return demoToolsDisabledResponse("POST /api/reset");
  try {
    // This deletes every medicine, batch, supplier, customer, purchase, sale, return
    // and non-root user in the shop. It's meant for wiping out test/demo data before
    // going live, not routine use — require the admin to type a confirmation phrase
    // rather than just clicking a button, so it can't be triggered by accident.
    const { db } = await requireTenant({ admin: true });
    const b = await req.json().catch(() => ({}));
    if (b.confirm !== "RESET") {
      const e = new Error('Type RESET to confirm — this permanently deletes all medicines, suppliers, customers, purchases and sales.') as Error & { status?: number };
      e.status = 400;
      throw e;
    }

    const summary = await db.$transaction(async (tx) => {
      const [medicineCount, supplierCount, customerCount, saleCount, purchaseCount, userCount] = await Promise.all([
        tx.medicine.count(),
        tx.supplier.count(),
        tx.customer.count(),
        tx.sale.count(),
        tx.purchase.count(),
        tx.user.count({ where: { isProtected: false } }),
      ]);

      // Allow this transaction (only) to remove append-only demo rows: customer payment
      // allocations and customer adjustments. Ends with the transaction.
      await tx.$executeRawUnsafe("SET LOCAL pms.allow_demo_reset = 'on'");
      await tx.customerPaymentAllocation.deleteMany({});
      await tx.customerAdjustment.deleteMany({});
      await tx.supplierPaymentAllocation.deleteMany({});
      await tx.stockTransaction.deleteMany({});
      await tx.returnItem.deleteMany({});
      await tx.return.deleteMany({});
      await tx.purchaseReturnItem.deleteMany({});
      await tx.purchaseReturn.deleteMany({});
      await tx.saleItem.deleteMany({});
      await tx.customerPayment.deleteMany({});
      await tx.sale.deleteMany({});
      await tx.purchaseItem.deleteMany({});
      await tx.supplierPayment.deleteMany({});
      await tx.purchase.deleteMany({});
      await tx.medicineBatch.deleteMany({});
      await tx.medicine.deleteMany({});
      await tx.supplier.deleteMany({});
      await tx.customer.deleteMany({});
      // By now no Sale/Purchase rows reference any non-root user, so this is safe.
      await tx.user.deleteMany({ where: { isProtected: false } });

      return { medicineCount, supplierCount, customerCount, saleCount, purchaseCount, userCount };
    });

    return NextResponse.json({ ok: true, removed: summary });
  } catch (e) {
    return apiError(e);
  }
}
