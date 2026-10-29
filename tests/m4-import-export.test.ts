// M4: Import / Export (IMPORT_EXPORT_SPEC). Imports go through the app's own purchase /
// opening-stock / supplier code paths, in one transaction, inside the importing pharmacy.
import { describe, expect, it } from "vitest";
import ExcelJS from "exceljs";
import { testDb as db, PHARMACY_A, makePharmacy } from "./db";
import { call, key, loginAs, makeMedicine, makeSupplier, makeUser } from "./helpers";
import { createPurchase } from "./purchase-helpers";
import { integritySnapshot, compareSnapshots } from "@/lib/integrity";
import { parseCsv, toCsv, neutralizeFormula } from "@/lib/import-export/csv";
import { writeXlsx } from "@/lib/import-export/xlsx";
import { DATASET_COLUMNS } from "@/lib/import-export/datasets";
import { DEFAULT_CASHIER_PERMISSIONS } from "@/lib/permissions";
import * as importApi from "@/app/api/import/route";
import * as importJob from "@/app/api/import/[id]/route";
import * as commitApi from "@/app/api/import/[id]/commit/route";
import * as cancelApi from "@/app/api/import/[id]/cancel/route";
import * as templateApi from "@/app/api/import/template/[dataset]/route";
import * as exportApi from "@/app/api/export/[dataset]/route";

const snapshot = () => integritySnapshot((sql) => db.$queryRawUnsafe(sql));

async function upload(dataset: string, fileName: string, content: string | Buffer, opts: Record<string, string> = {}) {
  const form = new FormData();
  form.set("dataset", dataset);
  form.set("file", new Blob([typeof content === "string" ? content : new Uint8Array(content)]), fileName);
  for (const [k, v] of Object.entries(opts)) form.set(k, v);
  const res = await importApi.POST(new Request("http://localhost/api/import", { method: "POST", body: form }));
  return { status: res.status, body: await res.json() };
}
const commit = (id: number, body: Record<string, unknown> = {}) => call(commitApi.POST, { params: { id: String(id) }, body });
async function download(handler: typeof exportApi.GET | typeof templateApi.GET, dataset: string, query = "") {
  const res = await handler(new Request(`http://localhost/x?${query}`), { params: Promise.resolve({ dataset }) });
  return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
}
async function xlsxRows(bytes: Buffer, sheet = 0) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  const ws = wb.worksheets[sheet];
  const out: (string | number | null)[][] = [];
  ws.eachRow((r) => out.push((r.values as unknown[]).slice(1).map((v) => (v == null ? null : (v as string | number)))));
  return { rows: out, frozen: ws.views[0]?.state === "frozen", bold: ws.getRow(1).font?.bold === true, sheets: wb.worksheets.map((w) => w.name) };
}
const csvOf = (headers: string[], rows: (string | number)[][]) => toCsv(headers, rows);
const MED_HEAD = ["Medicine Name", "Strength", "SKU", "Batch No.", "Expiry Date", "Quantity", "Free Quantity", "Purchase Price", "Selling Price", "Supplier", "Invoice Number", "Purchase Date"];

describe("templates", () => {
  it("every template downloads with the exact stored headings (Excel: bold, frozen, Help sheet; CSV: heading row)", async () => {
    await loginAs(await makeUser("ADMIN"));
    for (const ds of ["MEDICINES", "SUPPLIERS", "CUSTOMERS", "PURCHASES"] as const) {
      const expected = DATASET_COLUMNS[ds].filter((c) => c.stored !== false).map((c) => c.header);
      const x = await download(templateApi.GET, ds, "format=xlsx");
      expect(x.status).toBe(200);
      const parsed = await xlsxRows(x.bytes);
      expect(parsed.rows[0]).toEqual(expected);
      expect(parsed.bold && parsed.frozen).toBe(true);
      expect(parsed.sheets).toContain("Help");
      const c = await download(templateApi.GET, ds, "format=csv");
      expect(parseCsv(c.bytes.toString("utf8"))[0]).toEqual(expected);
      expect(c.bytes[0]).toBe(0xef); // UTF-8 BOM
    }
  });
});

describe("CSV and formula safety", () => {
  it("reads quotes, commas, line breaks, BOM and CRLF; neutralises formulas but keeps numbers", () => {
    expect(parseCsv('﻿A,B\r\n"x, ""y""","line1\nline2"\r\n')).toEqual([["A", "B"], ['x, "y"', "line1\nline2"]]);
    expect(neutralizeFormula("=HYPERLINK(\"x\")")).toBe("'=HYPERLINK(\"x\")");
    expect(neutralizeFormula("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(neutralizeFormula("-5")).toBe("-5");
    expect(neutralizeFormula("+977-9800000000")).toBe("'+977-9800000000");
  });
});

describe("Medicines & Stock import", () => {
  it("preview changes nothing and reports exact row errors; Unknown and not-stored columns are reported", async () => {
    await loginAs(await makeUser("ADMIN"));
    const before = await snapshot();
    const csv = csvOf([...MED_HEAD, "MRP", "Shelf"], [
      ["Paracetamol", "500mg", "", "B1", "31/02/2027", "10", "", "2", "", "", "", "", "", "A-1"],
      ["Amoxicillin", "", "", "B2", "2028-01-01", "0", "", "5", "", "", "", "", "", ""],
      ["Cetirizine", "", "", "", "2028-01-01", "10", "", "5", "", "", "", "", "", ""],
      ["Losartan", "", "", "L1", "2028-01-01", "10", "", "5", "", "Nobody Pharma", "INV-1", "", "120", ""],
      ["", "", "", "", "", "", "", "", "", "", "", "", "", ""],
    ]);
    const r = await upload("MEDICINES", "meds.csv", csv);
    expect(r.status).toBe(201);
    const rows = r.body.rows;
    expect(rows).toHaveLength(4); // blank row skipped
    expect(rows[0].messages).toContain("Expiry Date: '31/02/2027' is not a valid date");
    expect(rows[1].messages).toContain("Quantity: must be greater than zero");
    expect(rows[2].messages).toContain("Batch No.: is required");
    expect(rows[3].messages[0]).toMatch(/Supplier: 'Nobody Pharma' not found/);
    // MRP is stored since the consolidated release (no 'not stored' warning any more).
    expect(rows[3].warnings.join(' ')).not.toMatch(/not stored/);
    expect(r.body.summary).toMatchObject({ rows: 4, errors: 4, ok: 0, unknownColumns: ["Shelf"] });
    expect(compareSnapshots(before, await snapshot())).toEqual([]);
    expect(await db.medicine.count()).toBe(0);
  });

  it("free quantity: 100 + 10 free -> stock 110, supplier owes 100 x price only; same result as the Purchases page", async () => {
    const admin = await makeUser("ADMIN");
    await loginAs(admin);
    const viaPage = await makeSupplier({ name: "Page Pharma" });
    const med = await makeMedicine("Azithromycin");
    const manual = await createPurchase({ supplierId: viaPage.id, invoiceNo: "INV-77", paymentType: "CREDIT", lines: [{ medicineId: med.id, batchNumber: "AZ-1", quantity: 100, freeQuantity: 10, purchaseRate: 12 }] });
    expect(manual.status).toBe(201);
    await makeSupplier({ name: "Import Pharma" });
    const csv = csvOf(MED_HEAD, [["Ibuprofen", "400mg", "", "IB-1", "2028-12-31", "100", "10", "12", "15", "import pharma", "INV-77", "2026-10-01"]]);
    const r = await upload("MEDICINES", "ibu.csv", csv);
    expect(r.body.rows[0]).toMatchObject({ status: "OK" });
    expect(r.body.summary).toMatchObject({ stockUnits: 110, purchaseTotal: 1200, willCreate: { medicines: 1, purchases: 1 } });
    const c = await commit(r.body.id);
    expect(c.status).toBe(200);
    expect(c.body.status).toBe("COMMITTED");
    const imported = await db.purchase.findFirstOrThrow({ where: { supplier: { name: "Import Pharma" } }, include: { items: true } });
    const page = await db.purchase.findFirstOrThrow({ where: { supplierId: viaPage.id }, include: { items: true } });
    const shape = (p: typeof page) => ({ total: p.totalAmount, subtotal: p.subtotal, paid: p.paidAmount, type: p.paymentType, status: p.status, items: p.items.map((i) => [i.quantity, i.freeQuantity, i.purchaseRate, i.amount]) });
    expect(shape(imported)).toEqual(shape(page));
    expect(shape(imported)).toMatchObject({ total: 1200, items: [[100, 10, 12, 1200]] });
    const [s1, s2] = await Promise.all([db.supplier.findFirstOrThrow({ where: { name: "Import Pharma" } }), db.supplier.findUniqueOrThrow({ where: { id: viaPage.id } })]);
    expect(s1.dueAmount).toBe(1200);
    expect(s2.dueAmount).toBe(1200);
    const batch = await db.medicineBatch.findFirstOrThrow({ where: { batchNumber: "IB-1" } });
    expect(batch).toMatchObject({ quantity: 110, purchaseRate: 12, sellingRate: 15 });
    const st = await db.stockTransaction.findFirstOrThrow({ where: { batchId: batch.id } });
    expect(st).toMatchObject({ type: "PURCHASE", quantityIn: 110, balanceAfter: 110, purchaseId: imported.id, userId: admin.id });
  });

  it("opening stock (no invoice): batch + stock movement, no purchase and nothing owed; SKU auto-numbered", async () => {
    await loginAs(await makeUser("ADMIN"));
    await makeSupplier({ name: "Himal Pharma" });
    const r = await upload("MEDICINES", "open.csv", csvOf(MED_HEAD, [["Vitamin C", "", "", "VC-1", "2027-06-30", "40", "", "3", "", "Himal Pharma", "", ""]]));
    expect(r.body.rows[0].action).toMatch(/opening stock \+40/);
    await commit(r.body.id);
    expect(await db.purchase.count()).toBe(0);
    expect((await db.supplier.findFirstOrThrow({ where: { name: "Himal Pharma" } })).dueAmount).toBe(0);
    const med = await db.medicine.findFirstOrThrow({ where: { name: "Vitamin C" }, include: { batches: true } });
    expect(med.sku).toMatch(/^MED-\d{5}$/);
    expect(med.batches[0]).toMatchObject({ quantity: 40, batchNumber: "VC-1" });
    expect((await db.stockTransaction.findFirstOrThrow()).reference).toMatch(/Opening stock \(imported/);
  });

  it("duplicates and matching: existing medicine is reused (never duplicated), SKU / expiry / invoice conflicts are errors, a bad row skips its whole invoice", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await makeSupplier({ name: "Nepal Drugs" });
    const existing = await db.medicine.create({ data: { pharmacyId: PHARMACY_A, name: "Metformin", strength: "500mg", sku: "MET-1" } });
    await db.medicineBatch.create({ data: { pharmacyId: PHARMACY_A, medicineId: existing.id, batchNumber: "M1", purchaseRate: 1, sellingRate: 2, quantity: 5, expiryDate: new Date("2027-01-31") } });
    await createPurchase({ supplierId: s.id, invoiceNo: "OLD-9", paymentType: "CREDIT", lines: [{ medicineId: existing.id, batchNumber: "M0", quantity: 1, purchaseRate: 1 }] });
    const r = await upload("MEDICINES", "dups.csv", csvOf(MED_HEAD, [
      ["metformin", "500MG", "", "", "", "", "", "", "", "", "", ""], // master only, exists -> duplicate
      ["Metformin", "500mg", "", "M1", "2027-02-28", "5", "", "1", "", "", "", ""], // existing batch, other expiry
      ["Glimepiride", "", "MET-1", "", "", "", "", "", "", "", "", ""], // SKU of another medicine
      ["Metformin", "500mg", "", "M2", "2028-01-31", "5", "", "1", "", "Nepal Drugs", "OLD-9", ""], // invoice already recorded
      ["Atenolol", "", "", "A1", "2028-01-31", "5", "", "1", "", "Nepal Drugs", "NEW-1", ""], // ok on its own…
      ["Atenolol", "", "", "A2", "bad-date", "5", "", "1", "", "Nepal Drugs", "NEW-1", ""], // …but its invoice has a bad row
      ["Metformin", "500mg", "", "M3", "2028-03-31", "6", "", "1", "", "", "", ""], // ok: adds stock to the existing medicine
    ]));
    const rows = r.body.rows;
    expect(rows[0].status).toBe("DUPLICATE");
    expect(rows[1].messages).toContain("Expiry Date: batch M1 already exists with expiry 2027-01-31, not 2027-02-28");
    expect(rows[2].messages[0]).toBe("SKU 'MET-1' belongs to 'Metformin', not 'Glimepiride'");
    expect(rows[3].messages).toContain("Invoice OLD-9 already exists for Nepal Drugs");
    expect(rows[4].messages).toContain("Another row of invoice NEW-1 has an error, so the whole invoice is skipped");
    expect(rows[6]).toMatchObject({ status: "OK" });
    expect(rows[6].action).toMatch(/existing Metformin \(MET-1\)/);
    // With errors present the commit is refused unless "valid rows only" is chosen.
    expect((await commit(r.body.id)).body.code).toBe("HAS_ERRORS");
    const c = await commit(r.body.id, { validRowsOnly: true });
    expect(c.status).toBe(200);
    expect(await db.medicine.count({ where: { name: { equals: "Metformin", mode: "insensitive" } } })).toBe(1);
    expect(await db.medicine.count({ where: { name: "Atenolol" } })).toBe(0);
    expect(await db.medicineBatch.findFirstOrThrow({ where: { batchNumber: "M3" } })).toMatchObject({ medicineId: existing.id, quantity: 6 });
  });

  it("a new medicine repeated by its SKU is the same medicine (merged); the same SKU with another name is an error", async () => {
    await loginAs(await makeUser("ADMIN"));
    const r = await upload("MEDICINES", "sku.csv", csvOf(["Medicine Name", "Manufacturer", "SKU", "Batch No.", "Expiry Date", "Quantity", "Purchase Price"], [
      ["Cefixime", "Lomus", "CEF-9", "C1", "2028-01-31", "3", "1"],
      ["Cefixime", "", "CEF-9", "C2", "2028-02-29", "4", "1"],
      ["Cefuroxime", "", "CEF-9", "C3", "2028-02-29", "4", "1"],
    ]));
    expect(r.body.rows.map((x: { status: string }) => x.status)).toEqual(["OK", "OK", "ERROR"]);
    expect(r.body.rows[2].messages[0]).toBe("Same SKU / barcode as row 2 but a different Medicine Name: 'Cefuroxime' vs 'Cefixime'");
    await commit(r.body.id, { validRowsOnly: true });
    const meds = await db.medicine.findMany({ include: { batches: true } });
    expect(meds).toHaveLength(1);
    expect(meds[0].batches.map((b) => b.quantity).sort()).toEqual([3, 4]);
  });

  it("'update empty fields only' fills blanks of an existing medicine and never overwrites", async () => {
    await loginAs(await makeUser("ADMIN"));
    const med = await db.medicine.create({ data: { pharmacyId: PHARMACY_A, name: "Omeprazole", genericName: "Omeprazole", sku: "OME-1" } });
    const csv = csvOf(["Medicine Name", "SKU", "Generic Name", "Category", "Manufacturer"], [["Omeprazole", "OME-1", "Something else", "Antacid", "Lomus"]]);
    const r = await upload("MEDICINES", "fill.csv", csv, { updateEmptyFields: "true" });
    expect(r.body.rows[0].action).toMatch(/Fill empty fields/);
    await commit(r.body.id);
    expect(await db.medicine.findUniqueOrThrow({ where: { id: med.id } })).toMatchObject({ genericName: "Omeprazole", category: "Antacid", manufacturer: "Lomus", sku: "OME-1" });
  });
});

describe("commit safety", () => {
  it("rollback: a failure in the middle saves nothing; the job is FAILED and audited", async () => {
    await loginAs(await makeUser("ADMIN"));
    const before = await snapshot();
    const r = await upload("MEDICINES", "fail.csv", csvOf(MED_HEAD, [
      ["Med One", "", "", "X1", "2028-01-01", "5", "", "1", "", "", "", ""],
      ["Med Two", "", "", "X2", "2028-01-01", "5", "", "1", "", "", "", ""],
    ]));
    await db.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION t_fail_second() RETURNS trigger AS $$ BEGIN IF (SELECT count(*) FROM "MedicineBatch") >= 1 THEN RAISE EXCEPTION 'disk full'; END IF; RETURN NEW; END $$ LANGUAGE plpgsql`);
    await db.$executeRawUnsafe(`CREATE TRIGGER t_fail_second BEFORE INSERT ON "MedicineBatch" FOR EACH ROW EXECUTE FUNCTION t_fail_second()`);
    try {
      const c = await commit(r.body.id);
      expect(c.status).toBe(500);
      expect(c.body.error).toMatch(/nothing was saved/);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER t_fail_second ON "MedicineBatch"`);
      await db.$executeRawUnsafe(`DROP FUNCTION t_fail_second()`);
    }
    expect(compareSnapshots(before, await snapshot())).toEqual([]);
    expect(await db.medicine.count()).toBe(0);
    expect(await db.importJob.findUniqueOrThrow({ where: { id: r.body.id } })).toMatchObject({ status: "FAILED" });
    expect(await db.auditLog.count({ where: { action: "IMPORT_FAILED" } })).toBe(1);
  });

  it("stale preview: data changed after the preview -> refused, nothing saved", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await makeSupplier({ name: "Late Pharma" });
    const med = await makeMedicine("Ranitidine");
    const r = await upload("PURCHASES", "p.csv", csvOf(["Supplier", "Invoice Number", "SKU", "Batch No.", "Expiry Date", "Quantity", "Purchase Price"], [["Late Pharma", "INV-5", med.sku, "R1", "2028-01-01", "10", "2"]]));
    expect(r.body.rows[0].status).toBe("OK");
    await createPurchase({ supplierId: s.id, invoiceNo: "INV-5", paymentType: "CREDIT", lines: [{ medicineId: med.id, batchNumber: "R0", quantity: 1, purchaseRate: 2 }] });
    const c = await commit(r.body.id);
    expect(c.status).toBe(409);
    expect(c.body.code).toBe("STALE_PREVIEW");
    expect(await db.purchase.count()).toBe(1);
  });

  it("re-upload of an already imported file needs confirmation; double commit is impossible; cancel keeps history", async () => {
    await loginAs(await makeUser("ADMIN"));
    const file = csvOf(["Customer Name", "Phone"], [["Ram", "9800000001"]]);
    const first = await upload("CUSTOMERS", "c.csv", file);
    const [a, b] = await Promise.all([commit(first.body.id), commit(first.body.id)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect(await db.customer.count()).toBe(1);
    const again = await upload("CUSTOMERS", "c-copy.csv", file);
    expect(again.body.summary.alreadyImported.jobId).toBe(first.body.id);
    expect(again.body.rows[0].status).toBe("DUPLICATE");
    expect((await commit(again.body.id)).body.code).toBe("REUPLOAD_CONFIRM");
    const third = await upload("CUSTOMERS", "c2.csv", csvOf(["Customer Name"], [["Sita"]]));
    expect((await call(cancelApi.POST, { params: { id: String(third.body.id) }, body: {} })).body.status).toBe("CANCELLED");
    expect((await commit(third.body.id)).status).toBe(409);
    await expect(db.importJob.update({ where: { id: third.body.id }, data: { status: "PREVIEW" } })).rejects.toThrow(/finished import/);
    await expect(db.importJob.delete({ where: { id: first.body.id } })).rejects.toThrow(/cannot be deleted/);
    expect(await db.auditLog.count({ where: { action: { in: ["IMPORT_PREVIEW", "IMPORT_COMMITTED", "IMPORT_CANCELLED"] } } })).toBeGreaterThanOrEqual(5);
  });
});

describe("Suppliers, Customers and Purchases templates", () => {
  it("suppliers: opening balance enters the ledger; same name or PAN is a duplicate", async () => {
    await loginAs(await makeUser("ADMIN"));
    await makeSupplier({ name: "Existing Co" });
    const r = await upload("SUPPLIERS", "s.xlsx", await writeXlsx([{ name: "S", headers: ["Supplier Name", "PAN", "Opening Balance", "Active"], rows: [["New Co", "300", "1,500.50", "Yes"], ["existing co", "", "", ""], ["Other Co", "300", "", ""], ["Archived Co", "", "", "No"]] }]));
    expect(r.body.rows.map((x: { status: string }) => x.status)).toEqual(["OK", "DUPLICATE", "DUPLICATE", "OK"]);
    await commit(r.body.id);
    expect(await db.supplier.findFirstOrThrow({ where: { name: "New Co" } })).toMatchObject({ pan: "300", openingBalance: 1500.5, dueAmount: 1500.5 });
    expect((await db.supplier.findFirstOrThrow({ where: { name: "Archived Co" } })).isActive).toBe(false);
  });

  it("customers: opening balance becomes the amount due; same name + phone is a duplicate", async () => {
    await loginAs(await makeUser("ADMIN"));
    const r = await upload("CUSTOMERS", "c.csv", csvOf(["Customer Name", "Phone", "Opening Balance"], [["Hari", "98-0000-0002", "250"], ["hari", "9800000002", ""], ["Hari", "9811111111", ""]]));
    expect(r.body.rows.map((x: { status: string }) => x.status)).toEqual(["OK", "DUPLICATE", "OK"]);
    await commit(r.body.id);
    expect(await db.customer.findFirstOrThrow({ where: { phone: "98-0000-0002" } })).toMatchObject({ openingBalance: 250, dueAmount: 250 });
  });

  it("purchases: one invoice from several rows, paid amount -> receipt applied FIFO, rules on method and totals", async () => {
    await loginAs(await makeUser("ADMIN"));
    const s = await makeSupplier({ name: "Himal Pharma", openingBalance: 500 });
    const m1 = await makeMedicine("Pantoprazole");
    const m2 = await makeMedicine("Domperidone");
    const head = ["Supplier", "Invoice Number", "Medicine Name", "SKU", "Batch No.", "Expiry Date", "Quantity", "Free Quantity", "Purchase Price", "Paid Amount", "Payment Method"];
    const r = await upload("PURCHASES", "p.csv", csvOf(head, [
      ["Himal Pharma", "HP-1", "", m1.sku, "P1", "2028-01-01", "10", "2", "10", "400", "CASH"],
      ["Himal Pharma", "HP-1", m2.name, "", "D1", "2028-01-01", "20", "", "20", "", ""],
      ["Himal Pharma", "HP-2", m2.name, "", "D2", "2028-01-01", "1", "", "5", "50", ""],
      ["Himal Pharma", "HP-3", "Unknown Med", "", "U1", "2028-01-01", "1", "", "5", "", ""],
    ]));
    const rows = r.body.rows;
    expect(rows[0].status).toBe("OK");
    expect(rows[2].messages).toContain("Payment Method: is required when Paid Amount is more than 0");
    expect(rows[3].messages[0]).toMatch(/'Unknown Med' not found/);
    await commit(r.body.id, { validRowsOnly: true });
    const p = await db.purchase.findFirstOrThrow({ where: { invoiceNo: "HP-1" }, include: { items: true } });
    expect(p).toMatchObject({ totalAmount: 500, paymentType: "CREDIT" });
    expect(p.items).toHaveLength(2);
    const pay = await db.supplierPayment.findFirstOrThrow({ include: { allocations: true } });
    expect(pay).toMatchObject({ amount: 400, method: "CASH", source: "PURCHASE_UPFRONT" });
    expect(pay.paymentNo).toMatch(/^SPR-/);
    // Same rule as the Purchases page: the payment is applied to the oldest dues first
    // (FIFO) — here the opening balance — so the supplier is owed 500 + 500 - 400.
    expect(pay.allocations.map((a) => [a.purchaseId, a.amount])).toEqual([[null, 400]]);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: s.id } })).dueAmount).toBe(600);
  });
});

describe("exports", () => {
  it("round trip: Medicines & Stock export imports into an empty pharmacy with identical data", async () => {
    await loginAs(await makeUser("ADMIN"));
    await makeSupplier({ name: "Round Pharma" });
    const src = await upload("MEDICINES", "src.csv", csvOf([...MED_HEAD, "Generic Name", "Manufacturer", "Min Stock"], [
      ["Cefixime", "200mg", "CEF-1", "C1", "2028-01-31", "30", "", "9.5", "12", "Round Pharma", "", "", "Cefixime", "Lomus", "5"],
      ["Cefixime", "200mg", "CEF-1", "C2", "2028-06-30", "20", "", "9.75", "12", "", "", "", "", "", ""],
      ["Zinc", "", "", "", "", "", "", "", "", "", "", "", "", "", ""],
    ]));
    const sc = await commit(src.body.id);
    expect(sc.status).toBe(200);
    const x = await download(exportApi.GET, "medicines", "format=xlsx");
    expect(x.status).toBe(200);
    const pick = async (pid: number) =>
      (await db.medicine.findMany({ where: { pharmacyId: pid }, orderBy: { name: "asc" }, include: { batches: { orderBy: { batchNumber: "asc" } } } })).map((m) => ({
        name: m.name, strength: m.strength, sku: m.sku, generic: m.genericName, mfr: m.manufacturer, min: m.minStock,
        batches: m.batches.map((b) => [b.batchNumber, b.expiryDate.toISOString().slice(0, 10), b.quantity, b.purchaseRate, b.sellingRate]),
      }));
    const b = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", b.id));
    await makeSupplier({ name: "Round Pharma", pharmacyId: b.id });
    const r = await upload("MEDICINES", "round.xlsx", x.bytes);
    expect(r.body.summary).toMatchObject({ errors: 0 });
    await commit(r.body.id);
    expect(await pick(b.id)).toEqual(await pick(PHARMACY_A));
  });

  it("every export: only the signed-in pharmacy's rows, visible headings, CSV and Excel, audited", async () => {
    await loginAs(await makeUser("ADMIN"));
    const a = await makeMedicine("A-ONLY-MED");
    await createPurchase({ total: 1000, paymentType: "CASH", paid: 1000 });
    const b = await makePharmacy("PH-B");
    await db.medicine.create({ data: { pharmacyId: b.id, name: "B-SECRET-MED", sku: a.sku } });
    await db.supplier.create({ data: { pharmacyId: b.id, name: "B-SECRET-SUPPLIER" } });
    for (const ds of ["medicines", "stock", "stock-movements", "purchases", "purchase-returns", "suppliers", "supplier-payments", "sales", "sales-returns", "customers"]) {
      for (const format of ["csv", "xlsx"]) {
        const res = await download(exportApi.GET, ds, `format=${format}`);
        expect(res.status, `${ds}.${format}`).toBe(200);
        expect(res.headers.get("content-disposition")).toMatch(new RegExp(`PH-A-${ds}-\\d{8}-\\d{4}\\.${format}`));
        const content = format === "csv" ? res.bytes.toString("utf8") : JSON.stringify((await xlsxRows(res.bytes)).rows);
        expect(content).not.toMatch(/B-SECRET/);
      }
    }
    const med = parseCsv((await download(exportApi.GET, "medicines", "format=csv")).bytes.toString("utf8"));
    expect(med.some((row) => row[0] === a.name)).toBe(true);
    expect(await db.auditLog.count({ where: { action: "EXPORT", pharmacyId: PHARMACY_A } })).toBe(21);
  });

  it("formula injection is neutralised in CSV and Excel exports", async () => {
    await loginAs(await makeUser("ADMIN"));
    await db.medicine.create({ data: { pharmacyId: PHARMACY_A, name: '=HYPERLINK("http://evil","x")', sku: "EVIL-1" } });
    const csv = parseCsv((await download(exportApi.GET, "medicines", "format=csv")).bytes.toString("utf8"));
    expect(csv[1][0]).toBe(`'=HYPERLINK("http://evil","x")`);
    const x = await xlsxRows((await download(exportApi.GET, "medicines", "format=xlsx")).bytes);
    expect(x.rows[1][0]).toBe(`'=HYPERLINK("http://evil","x")`);
  });

  it("date range filter on dated exports", async () => {
    await loginAs(await makeUser("ADMIN"));
    await createPurchase({ total: 100, paymentType: "CASH", paid: 100, date: "2026-09-01", invoiceNo: "SEP" });
    await createPurchase({ total: 100, paymentType: "CASH", paid: 100, date: "2026-10-01", invoiceNo: "OCT" });
    const rows = parseCsv((await download(exportApi.GET, "purchases", "format=csv&from=2026-10-01&to=2026-10-31")).bytes.toString("utf8"));
    expect(rows.slice(1).map((r) => r[2])).toEqual(["OCT"]);
    expect((await download(exportApi.GET, "purchases", "from=bad")).status).toBe(400);
  });
});

describe("who may import / export", () => {
  it("cashier: never import; export only when granted, limited to data they may view; no cost columns without cost permission", async () => {
    const admin = await makeUser("ADMIN");
    await loginAs(admin);
    await createPurchase({ total: 1000, paymentType: "CASH", paid: 1000 });
    await loginAs(await makeUser("CASHIER"));
    expect((await upload("CUSTOMERS", "c.csv", "Customer Name\r\nX\r\n")).status).toBe(403);
    expect((await download(templateApi.GET, "CUSTOMERS")).status).toBe(403);
    expect((await call(importApi.GET)).status).toBe(403);
    expect((await download(exportApi.GET, "medicines")).status).toBe(403); // export not granted by default
    await loginAs(await makeUser("CASHIER", PHARMACY_A, { permissions: { ...DEFAULT_CASHIER_PERMISSIONS, export: ["view"] } }));
    const stock = parseCsv((await download(exportApi.GET, "stock", "format=csv")).bytes.toString("utf8"));
    expect(stock[0]).not.toContain("Purchase Price");
    expect(stock[0]).not.toContain("Stock Value (cost)");
    expect((await download(exportApi.GET, "purchases")).status).toBe(403); // no purchases permission
    expect((await download(exportApi.GET, "nope")).status).toBe(404);
  });

  it("another pharmacy's import job is not found", async () => {
    await loginAs(await makeUser("ADMIN"));
    const r = await upload("CUSTOMERS", "c.csv", csvOf(["Customer Name"], [["Gita"]]));
    const b = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", b.id));
    expect((await call(importJob.GET, { params: { id: String(r.body.id) } })).status).toBe(404);
    expect((await commit(r.body.id)).status).toBe(404);
    expect((await call(cancelApi.POST, { params: { id: String(r.body.id) }, body: {} })).status).toBe(404);
    expect(await db.customer.count()).toBe(0);
  });

  it("files are checked: type, size, headings, row limit", async () => {
    await loginAs(await makeUser("ADMIN"));
    expect((await upload("CUSTOMERS", "c.txt", "x")).body.error).toMatch(/Only \.xlsx/);
    expect((await upload("CUSTOMERS", "c.xlsx", "Customer Name\nX")).body.error).toMatch(/not an Excel workbook/);
    expect((await upload("CUSTOMERS", "c.csv", "Name,Phone\r\nX,1\r\n")).body.error).toMatch(/required column\(s\) missing: Customer Name/);
    expect((await upload("CUSTOMERS", "c.csv", Buffer.alloc(6 * 1024 * 1024, 65))).body.error).toMatch(/larger than 5 MB/);
    const many = "Customer Name\r\n" + Array.from({ length: 5001 }, (_, i) => `C${i}`).join("\r\n");
    expect((await upload("CUSTOMERS", "c.csv", many)).body.error).toMatch(/limit is 5000/);
    expect((await upload("CUSTOMERS", "c.csv", "Customer Name,Customer Name\r\nX,Y\r\n")).body.error).toMatch(/appear twice/);
    expect(key()).toBeTruthy();
  });
});
