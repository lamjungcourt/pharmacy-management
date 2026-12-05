// RC3 — safe DEVELOPMENT sample data:  npm run db:seed-sample
//
// Fills the first pharmacy (PH-0001, created by `npm run db:seed`) with a small, realistic
// data set for trying the RC3 features: suppliers, taxable and VAT-exempt medicines with
// MRP, two finalized purchases (VAT %, invoice discount, extra charges, free units), one
// open purchase draft and two customers. Everything goes through the same code as the app
// (stock, supplier ledger, audit), so the figures are consistent.
//
// Refuses to run:
//   * when NODE_ENV=production (never on a live installation);
//   * when the database name does not contain "dev", "test", "demo" or "training";
//   * when the pharmacy already has any purchase or sale (never mixes with real records).
import type { PrismaClient } from "@prisma/client";
import { tenantDb } from "../lib/tenant";
import { checkPurchaseInput, createPurchaseInTx } from "../lib/purchase-create";
import { purchaseCreateInput } from "../lib/validation/purchase";
import { createDraft } from "../lib/purchase-drafts";

export class SampleRefused extends Error {}
function refuse(msg: string): never {
  throw new SampleRefused(`Sample data NOT loaded — ${msg}. Nothing was changed.`);
}

/** Load the sample data. `db` is the base (unscoped) client; exported for the tests. */
export async function loadSampleData(db: PrismaClient, url = process.env.DATABASE_URL ?? "") {
  if (process.env.NODE_ENV === "production") refuse("NODE_ENV is production");
  let dbName = "";
  try {
    dbName = new URL(url).pathname.replace(/^\//, "");
  } catch {
    refuse("DATABASE_URL is not set or not a valid URL");
  }
  if (!/(dev|test|demo|training)/i.test(dbName)) refuse(`database "${dbName}" does not look like a development database (its name must contain dev, test, demo or training)`);

  const pharmacy = await db.pharmacy.findUnique({ where: { code: "PH-0001" } });
  if (!pharmacy) refuse("pharmacy PH-0001 not found — run `npm run db:seed` first");
  const admin = await db.user.findFirst({ where: { pharmacyId: pharmacy.id, role: "PHARMACY_ADMIN" } });
  if (!admin) refuse("no Pharmacy Admin found — run `npm run db:seed` first");
  const [purchases, sales] = await Promise.all([db.purchase.count({ where: { pharmacyId: pharmacy.id } }), db.sale.count({ where: { pharmacyId: pharmacy.id } })]);
  if (purchases + sales > 0) refuse(`pharmacy ${pharmacy.code} already has ${purchases} purchase(s) and ${sales} sale(s)`);

  const t = tenantDb(pharmacy.id, db);
  const actor = { id: admin.id, username: admin.username, role: "PHARMACY_ADMIN" as const, pharmacyId: pharmacy.id };
  await t.pharmacy.update({ where: { id: pharmacy.id }, data: { vatRate: pharmacy.vatRate || 13 } });

  const supA = await t.supplier.create({ data: { pharmacyId: pharmacy.id, name: "Sample Pharma Distributors", company: "Sample Pharma Pvt. Ltd.", phone: "9800000001" } });
  const supB = await t.supplier.create({ data: { pharmacyId: pharmacy.id, name: "Sample Health Traders", phone: "9800000002" } });

  const meds: { name: string; generic: string; form: string; strength: string; exempt: boolean; buy: number; sell: number; mrp: number }[] = [
    { name: "Paracetamol", generic: "Paracetamol", form: "Tablet", strength: "500mg", exempt: true, buy: 1.2, sell: 2, mrp: 2 },
    { name: "Amoxicillin", generic: "Amoxicillin", form: "Capsule", strength: "500mg", exempt: true, buy: 6, sell: 9, mrp: 9.5 },
    { name: "Cetirizine", generic: "Cetirizine", form: "Tablet", strength: "10mg", exempt: true, buy: 1.5, sell: 3, mrp: 3 },
    { name: "Omeprazole", generic: "Omeprazole", form: "Capsule", strength: "20mg", exempt: true, buy: 3, sell: 5, mrp: 5.5 },
    { name: "Hand Sanitizer 100ml", generic: "Ethanol 70%", form: "Bottle", strength: "100ml", exempt: false, buy: 80, sell: 110, mrp: 120 },
    { name: "Baby Lotion 200ml", generic: "Moisturiser", form: "Bottle", strength: "200ml", exempt: false, buy: 210, sell: 290, mrp: 300 },
    { name: "Face Mask (N95)", generic: "Respirator", form: "Piece", strength: "", exempt: false, buy: 35, sell: 60, mrp: 60 },
    { name: "Digital Thermometer", generic: "Thermometer", form: "Piece", strength: "", exempt: false, buy: 250, sell: 380, mrp: 400 },
  ];
  const created = [] as { id: number; m: (typeof meds)[number] }[];
  for (const [i, m] of meds.entries()) {
    const med = await t.medicine.create({
      data: { pharmacyId: pharmacy.id, name: m.name, genericName: m.generic, dosageForm: m.form, strength: m.strength || null, sku: `SMP-${String(i + 1).padStart(3, "0")}`, minStock: 10, reorderLevel: 10, vatExempt: m.exempt },
    });
    created.push({ id: med.id, m });
  }

  const today = new Date().toISOString().slice(0, 10);
  const nextYear = `${new Date().getFullYear() + 2}-06-30`;
  const purchase = async (raw: Record<string, unknown>) => {
    const b = purchaseCreateInput.parse(raw);
    const checked = checkPurchaseInput(b);
    return t.$transaction((tx) => createPurchaseInTx(tx, admin.id, pharmacy.id, b, checked), { timeout: 30_000 });
  };
  // 1) medicines (VAT-exempt), credit purchase with 2% invoice discount and free units
  const lines1 = created.filter((c) => c.m.exempt).map((c, i) => ({ medicineId: c.id, batchNumber: `SB-${i + 1}01`, quantity: 100, freeQuantity: i === 0 ? 10 : 0, purchaseRate: c.m.buy, sellingRate: c.m.sell, mrp: c.m.mrp, expiryDate: nextYear }));
  await purchase({ supplierId: supA.id, invoiceNo: "SMP-INV-001", purchaseDate: today, paymentType: "CREDIT", paidAmount: 0, discountPercent: 2, landedCharges: 50, items: lines1, idempotencyKey: "sample-purchase-0001" });
  // 2) taxable goods with 13% VAT, cash
  const lines2 = created.filter((c) => !c.m.exempt).map((c, i) => ({ medicineId: c.id, batchNumber: `SB-${i + 1}02`, quantity: 20, purchaseRate: c.m.buy, sellingRate: c.m.sell, mrp: c.m.mrp, vatPercent: 13, expiryDate: nextYear }));
  const b2 = purchaseCreateInput.parse({ supplierId: supB.id, invoiceNo: "SMP-INV-002", purchaseDate: today, paymentType: "CASH", paidAmount: 0, paymentMethod: "CASH", items: lines2, idempotencyKey: "sample-purchase-0002" });
  const { computePurchaseTotals } = await import("../lib/purchase-service");
  const { termsOf } = await import("../lib/purchase-create");
  b2.paidAmount = computePurchaseTotals(b2.items, termsOf(b2)).totalAmount;
  await t.$transaction((tx) => createPurchaseInTx(tx, admin.id, pharmacy.id, b2, checkPurchaseInput(b2)), { timeout: 30_000 });
  // 3) an open draft to resume
  await t.$transaction((tx) =>
    createDraft(tx, actor, {
      supplierId: String(supA.id), invoiceNo: "SMP-INV-003 (draft)", purchaseDate: today, paymentType: "CREDIT",
      items: [{ medicineId: String(created[0].id), batchNumber: "SB-DRAFT", quantity: "50", purchaseRate: "1.2", sellingRate: "2", expiryDate: nextYear }],
    })
  );
  await t.customer.create({ data: { pharmacyId: pharmacy.id, name: "Sample Customer (credit)", phone: "9800000003" } });
  await t.customer.create({ data: { pharmacyId: pharmacy.id, name: "Sample Walk-in Regular", phone: "9800000004" } });
  return `Sample data loaded into ${pharmacy.code} (${dbName}): 2 suppliers, ${meds.length} medicines (4 VAT-exempt), 2 purchases, 1 open draft, 2 customers.`;
}

// Run directly (npm run db:seed-sample), not when imported by the tests.
if (/seed-dev-sample\.ts$/.test(process.argv[1] ?? "")) {
  import("../lib/prisma").then(async ({ db }) => {
    try {
      console.log(await loadSampleData(db));
    } catch (e) {
      console.error(e instanceof SampleRefused ? e.message : e);
      process.exitCode = 1;
    } finally {
      await db.$disconnect();
    }
  });
}
