import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { demoToolsDisabledResponse, demoToolsEnabled } from "@/lib/demo-tools";

// Demo data for trying the app out. Since M1 it only ever touches the caller's own
// pharmacy: it no longer creates/changes user accounts or the pharmacy profile (the
// caller is already a signed-in admin and the pharmacy profile already exists).
const DEMO_MEDICINES: [string, string, string][] = [
  ["Paracetamol 500mg", "Paracetamol", "Tablet"],
  ["Amoxicillin 500mg", "Amoxicillin", "Capsule"],
  ["Omeprazole 20mg", "Omeprazole", "Capsule"],
  ["Cetirizine 10mg", "Cetirizine", "Tablet"],
  ["Azithromycin 500mg", "Azithromycin", "Tablet"],
  ["ORS", "Oral Rehydration Salts", "Sachet"],
  ["Cough Syrup", "Dextromethorphan", "Bottle"],
  ["Vitamin C 500mg", "Ascorbic Acid", "Tablet"],
  ["Ibuprofen 400mg", "Ibuprofen", "Tablet"],
  ["Metformin 500mg", "Metformin", "Tablet"],
  ["Amlodipine 5mg", "Amlodipine", "Tablet"],
  ["Pantoprazole 40mg", "Pantoprazole", "Tablet"],
  ["Diclofenac Gel", "Diclofenac", "Tube"],
  ["Antacid Syrup", "Aluminium Hydroxide", "Bottle"],
  ["Multivitamin", "Multivitamins", "Tablet"],
];

export async function POST() {
  // Production refuses demo data for everyone, administrators included (lib/demo-tools).
  if (!demoToolsEnabled()) return demoToolsDisabledResponse("POST /api/seed");
  try {
    // Only an existing admin may (re)run the demo data seeder.
    const { db, pharmacyId, username } = await requireTenant({ admin: true });
    const supplier =
      (await db.supplier.findFirst({ where: { name: "Sample Pharma Supplier" } })) ??
      (await db.supplier.create({ data: { pharmacyId, name: "Sample Pharma Supplier", company: "Nepal Pharma" } }));
    for (let x = 0; x < DEMO_MEDICINES.length; x++) {
      const [name, generic, unit] = DEMO_MEDICINES[x];
      const sku = `MED-${x + 1}`;
      const m = await db.medicine.upsert({
        where: { pharmacyId_sku: { pharmacyId, sku } },
        create: { pharmacyId, name, genericName: generic, unit, sku, minStock: x % 4 === 0 ? 20 : 5 },
        update: {},
      });
      const d = new Date();
      d.setDate(d.getDate() + (x === 0 ? -10 : x === 1 ? 15 : 30 + x * 10));
      await db.medicineBatch.upsert({
        where: { medicineId_batchNumber: { medicineId: m.id, batchNumber: `B-${x + 1}` } },
        create: {
          pharmacyId,
          medicineId: m.id,
          batchNumber: `B-${x + 1}`,
          purchaseRate: 10 + x,
          sellingRate: 15 + x,
          quantity: x % 4 === 0 ? 3 : 30 + x,
          expiryDate: d,
          supplierId: supplier.id,
        },
        update: {},
      });
    }
    return NextResponse.json({ ok: true, user: username });
  } catch (e) {
    return apiError(e);
  }
}
