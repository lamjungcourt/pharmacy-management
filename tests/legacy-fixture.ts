// Legacy data exactly as the pre-ledger code would have left it (each Supplier.dueAmount
// is what the old increment/decrement logic produced). Used by the backfill tests and
// for dry-run rehearsals on scratch databases.
import type { PrismaClient } from "@prisma/client";
import { PHARMACY_A } from "./db";

const day = (d: number) => new Date(Date.UTC(2026, 8, d, 6, 0, 0)); // September 2026

export type LegacyScenario = Awaited<ReturnType<typeof seedLegacyScenario>>;

/** All legacy rows belong to the default test pharmacy (Pharmacy A). */
const PH = PHARMACY_A;

export async function seedLegacyScenario(db: PrismaClient) {
  const admin = await db.user.create({ data: { pharmacyId: PH, name: "Admin", username: "legacy-admin", passwordHash: "x", role: "PHARMACY_ADMIN" } });
  const med = await db.medicine.create({ data: { pharmacyId: PH, name: "Paracetamol 500mg", sku: "LEG-PARA" } });
  let batchSeq = 0;
  const batch = async (supplierId: number | null, qty: number, rate: number) =>
    db.medicineBatch.create({
      data: { pharmacyId: PH, medicineId: med.id, batchNumber: `LB-${++batchSeq}`, purchaseRate: rate, sellingRate: rate * 1.2, quantity: qty, expiryDate: new Date("2028-01-01"), supplierId },
    });
  const purchase = async (o: {
    supplierId: number | null; total: number; paid: number; d: number; status?: "COMPLETED" | "CANCELLED";
    invoiceNo?: string; linkedPayment?: number | null; batchId?: number; qty?: number;
  }) => {
    const p = await db.purchase.create({
      data: {
        pharmacyId: PH,
        supplierId: o.supplierId, invoiceNo: o.invoiceNo, purchaseDate: day(o.d), status: o.status ?? "COMPLETED",
        subtotal: o.total, totalAmount: o.total, paidAmount: o.paid, paymentType: o.paid >= o.total ? "CASH" : "CREDIT",
        paidDate: o.paid > 0 ? day(o.d) : null, createdById: admin.id,
        items: o.batchId ? { create: [{ pharmacyId: PH, medicineId: med.id, batchId: o.batchId, quantity: o.qty ?? 1, purchaseRate: o.total / (o.qty ?? 1), sellingRate: 1, amount: o.total }] } : undefined,
      },
    });
    const linked = o.linkedPayment === undefined ? o.paid : o.linkedPayment;
    if (o.supplierId && linked && linked > 0) {
      await db.supplierPayment.create({ data: { pharmacyId: PH, supplierId: o.supplierId, purchaseId: p.id, amount: linked, paidDate: day(o.d) } });
    }
    return p;
  };
  const standalonePayment = (supplierId: number, amount: number, d: number) =>
    db.supplierPayment.create({ data: { pharmacyId: PH, supplierId, amount, paidDate: day(d) } });
  const supplier = (name: string, dueAmount: number, extra: { openingBalance?: number; isActive?: boolean } = {}) =>
    db.supplier.create({ data: { pharmacyId: PH, name, dueAmount, openingBalance: extra.openingBalance ?? 0, isActive: extra.isActive ?? true, createdAt: day(1) } });

  // S1 — the requirement example: 100,000 purchase, 30,000 paid, later 20,000 paid.
  const s1 = await supplier("ABC Pharma", 50_000);
  const s1p = await purchase({ supplierId: s1.id, total: 100_000, paid: 30_000, d: 1, invoiceNo: "PUR-001" });
  await standalonePayment(s1.id, 20_000, 5);

  // S2 — overpaid via the old Pay button (dueAmount went negative).
  const s2 = await supplier("Overpaid Traders", -5_000);
  await purchase({ supplierId: s2.id, total: 10_000, paid: 0, d: 2 });
  await standalonePayment(s2.id, 15_000, 3);

  // S3 — partly paid purchase later voided: old void lost the 10,000 paid up front.
  const s3 = await supplier("Voided Supplies", -5_000);
  await purchase({ supplierId: s3.id, total: 40_000, paid: 10_000, d: 3, status: "CANCELLED" });
  await standalonePayment(s3.id, 5_000, 4);

  // S4 — purchase edited to a higher paid amount without a payment row.
  const s4 = await supplier("Edited Paid Co", 12_000);
  await purchase({ supplierId: s4.id, total: 20_000, paid: 8_000, d: 4, linkedPayment: 5_000 });

  // S5 — purchase edited down (total 9,000 -> 6,000); paidAmount was clamped to 6,000.
  const s5 = await supplier("Clamped Edit Ltd", 0);
  await purchase({ supplierId: s5.id, total: 6_000, paid: 6_000, d: 5, linkedPayment: 9_000 });

  // S6 — opening balance partly settled.
  const s6 = await supplier("Opening Balance Pvt", 15_000, { openingBalance: 25_000 });
  await standalonePayment(s6.id, 10_000, 6);

  // S7 — return traceable to exactly one purchase.
  const s7 = await supplier("Returns Linked", 800);
  const b7 = await batch(null, 8, 100);
  const s7p = await purchase({ supplierId: s7.id, total: 1_000, paid: 0, d: 7, batchId: b7.id, qty: 10 });
  await db.medicineBatch.update({ where: { id: b7.id }, data: { supplierId: s7.id } });
  const s7r = await db.purchaseReturn.create({
    data: { pharmacyId: PH, supplierId: s7.id, returnDate: day(8), totalAmount: 200, reason: "Damaged", items: { create: [{ pharmacyId: PH, medicineId: med.id, batchId: b7.id, quantity: 2, purchaseRate: 100, amount: 200 }] } },
  });

  // S8 — return whose batch was bought twice (ambiguous -> stays unlinked).
  const s8 = await supplier("Returns Ambiguous", 1_700);
  const b8 = await batch(null, 18, 100);
  await purchase({ supplierId: s8.id, total: 1_000, paid: 0, d: 8, batchId: b8.id, qty: 10 });
  await purchase({ supplierId: s8.id, total: 1_000, paid: 0, d: 9, batchId: b8.id, qty: 10 });
  await db.purchaseReturn.create({
    data: { pharmacyId: PH, supplierId: s8.id, returnDate: day(10), totalAmount: 300, items: { create: [{ pharmacyId: PH, medicineId: med.id, batchId: b8.id, quantity: 3, purchaseRate: 100, amount: 300 }] } },
  });

  // S9 — dueAmount drifted from the records (unexplained difference to review).
  const s9 = await supplier("Drifted Balance", 1_123.45);
  await purchase({ supplierId: s9.id, total: 1_000, paid: 0, d: 9 });

  // S10 — archived supplier still owed money.
  const s10 = await supplier("Archived Owed", 4_000, { isActive: false });
  await purchase({ supplierId: s10.id, total: 4_000, paid: 0, d: 10 });

  // S11 — duplicate invoice number for one supplier (blocks the unique constraint).
  const s11 = await supplier("Duplicate Invoices", 3_000);
  await purchase({ supplierId: s11.id, total: 1_000, paid: 0, d: 11, invoiceNo: "INV-DUP" });
  await purchase({ supplierId: s11.id, total: 2_000, paid: 0, d: 12, invoiceNo: "INV-DUP" });

  // S12 — fully settled supplier (no change expected).
  const s12 = await supplier("Settled Supplier", 0);
  await purchase({ supplierId: s12.id, total: 5_000, paid: 5_000, d: 12 });

  // Supplier-less credit purchase: the unpaid part was never tracked anywhere.
  const orphan = await purchase({ supplierId: null, total: 2_500, paid: 500, d: 13 });

  return {
    adminId: admin.id,
    ids: { s1: s1.id, s2: s2.id, s3: s3.id, s4: s4.id, s5: s5.id, s6: s6.id, s7: s7.id, s8: s8.id, s9: s9.id, s10: s10.id, s11: s11.id, s12: s12.id },
    s1PurchaseId: s1p.id,
    s7PurchaseId: s7p.id,
    s7ReturnId: s7r.id,
    orphanPurchaseId: orphan.id,
    expected: {
      s1: 50_000, s2: -5_000, s3: -15_000, s4: 12_000, s5: -3_000, s6: 15_000, s7: 800, s8: 1_700, s9: 1_000, s10: 4_000, s11: 3_000, s12: 0,
    } as Record<string, number>,
  };
}
