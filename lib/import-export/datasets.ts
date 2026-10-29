// Import templates (IMPORT_EXPORT_SPEC §2). Headings are the visible column names;
// on import, column order is free and headings are matched case-insensitively,
// ignoring spaces, * and punctuation. Unknown columns are reported, never used.
//
// `stored: false` columns are in the approved spec but this version of the app has no
// field for them yet (Brand, HSN/SAC, medicine VAT %, Invoice Date). They are
// recognised so a file containing them is not rejected, and any value in them is shown
// as a warning ("not stored by this version") — never silently dropped.
import { headerKey } from "./values";

export type ImportDataset = "MEDICINES" | "SUPPLIERS" | "CUSTOMERS" | "PURCHASES";
export const IMPORT_DATASETS: ImportDataset[] = ["MEDICINES", "SUPPLIERS", "CUSTOMERS", "PURCHASES"];

export type ColumnDef = { key: string; header: string; required?: string; help: string; stored?: boolean; aliases?: string[] };

export const DATASET_LABEL: Record<ImportDataset, string> = {
  MEDICINES: "Medicines & Stock",
  SUPPLIERS: "Suppliers",
  CUSTOMERS: "Customers",
  PURCHASES: "Purchases (lines)",
};

export const TEMPLATE_FILE: Record<ImportDataset, string> = {
  MEDICINES: "medicines-and-stock",
  SUPPLIERS: "suppliers",
  CUSTOMERS: "customers",
  PURCHASES: "purchases",
};

const MEDICINES: ColumnDef[] = [
  { key: "name", header: "Medicine Name", required: "*", help: "Required. 1–200 characters." },
  { key: "genericName", header: "Generic Name", help: "Optional." },
  { key: "brand", header: "Brand", help: "Not stored by this version (shown as a warning).", stored: false },
  { key: "manufacturer", header: "Manufacturer", help: "Optional. Used to tell apart medicines with the same name." },
  { key: "category", header: "Category", help: "Optional." },
  { key: "strength", header: "Strength", help: "Optional, e.g. 500mg." },
  { key: "dosageForm", header: "Dosage Form", help: "Optional: Tablet, Capsule, Syrup…" },
  { key: "unit", header: "Unit", help: "Optional. Default: unit." },
  { key: "sku", header: "SKU", help: "Optional. Blank = automatic code (MED-00001…). Must not belong to a different medicine." },
  { key: "barcode", header: "Barcode", help: "Optional. Unique within your pharmacy." },
  { key: "hsn", header: "HSN/SAC", help: "Not stored by this version (shown as a warning).", stored: false },
  { key: "vatPercent", header: "VAT/Tax", help: "Not stored by this version (shown as a warning).", stored: false },
  { key: "minStock", header: "Min Stock", help: "Optional whole number ≥ 0 (low-stock warning level)." },
  { key: "reorderLevel", header: "Reorder Level", help: "Optional whole number ≥ 0." },
  { key: "batchNumber", header: "Batch No.", required: "* for stock", help: "Required when the row adds stock.", aliases: ["batch", "batchnumber"] },
  { key: "expiryDate", header: "Expiry Date", required: "* for stock", help: "YYYY-MM-DD or DD/MM/YYYY.", aliases: ["expiry", "expdate"] },
  { key: "quantity", header: "Quantity", required: "* for stock", help: "PAID / purchased quantity, whole number > 0. For opening stock: the quantity on hand.", aliases: ["qty"] },
  { key: "freeQuantity", header: "Free Quantity", help: "Free / bonus units, whole number ≥ 0. Added to stock, not to the amount payable.", aliases: ["freeqty", "bonus"] },
  { key: "totalReceived", header: "Total Received Quantity", help: "Optional check: if filled it must equal Quantity + Free Quantity." },
  { key: "purchasePrice", header: "Purchase Price", required: "* for stock", help: "Per paid unit, ≥ 0.", aliases: ["costprice", "purchaserate"] },
  { key: "mrp", header: "MRP", help: "Optional. Maximum retail price per unit (stored separately from the selling price)." },
  { key: "sellingPrice", header: "Selling Price", help: "Optional. Blank = Purchase Price.", aliases: ["sellingrate", "saleprice"] },
  { key: "discount", header: "Discount", help: "Line discount in Rs. (purchase rows), ≤ Quantity × Purchase Price." },
  { key: "vatAmount", header: "VAT/Tax Amount", help: "Line VAT in Rs. (purchase rows)." },
  { key: "supplier", header: "Supplier", help: "Supplier name. Must exist, or tick 'create missing suppliers'." },
  { key: "invoiceNo", header: "Invoice Number", help: "With Supplier: rows with the same Supplier + Invoice Number become ONE purchase (credit, unpaid) — exactly like the Purchases page. Without: opening stock (no amount owed).", aliases: ["invoiceno", "billno"] },
  { key: "purchaseDate", header: "Purchase Date", help: "Optional, default today. Not in the future." },
];

const SUPPLIERS: ColumnDef[] = [
  { key: "name", header: "Supplier Name", required: "*", help: "Required." },
  { key: "contactPerson", header: "Contact Person", help: "Optional." },
  { key: "phone", header: "Phone", help: "Optional." },
  { key: "email", header: "Email", help: "Optional." },
  { key: "address", header: "Address", help: "Optional." },
  { key: "pan", header: "PAN", help: "Optional. A supplier with the same PAN already in your pharmacy is a duplicate." },
  { key: "vatNo", header: "VAT No.", help: "Optional." },
  { key: "regNo", header: "Registration No.", help: "Optional." },
  { key: "paymentTerms", header: "Payment Terms", help: "Optional." },
  { key: "openingBalance", header: "Opening Balance", help: "Amount you already owe this supplier, ≥ 0. Goes into the supplier ledger." },
  { key: "notes", header: "Notes", help: "Optional." },
  { key: "active", header: "Active", help: "Yes / No. Default Yes." },
];

const CUSTOMERS: ColumnDef[] = [
  { key: "name", header: "Customer Name", required: "*", help: "Required." },
  { key: "phone", header: "Phone", help: "Optional. Same name + phone already in your pharmacy is a duplicate." },
  { key: "email", header: "Email", help: "Optional." },
  { key: "address", header: "Address", help: "Optional." },
  { key: "panVat", header: "PAN/VAT", help: "Optional." },
  { key: "openingBalance", header: "Opening Balance", help: "Amount the customer already owes you, ≥ 0." },
  { key: "active", header: "Active", help: "Yes / No. Default Yes." },
];

const PURCHASES: ColumnDef[] = [
  { key: "supplier", header: "Supplier", required: "*", help: "Supplier name. Must exist, or tick 'create missing suppliers'." },
  { key: "invoiceNo", header: "Invoice Number", required: "*", help: "Rows with the same Supplier + Invoice Number are one purchase. An invoice already recorded is an error.", aliases: ["invoiceno", "billno"] },
  { key: "invoiceDate", header: "Invoice Date", help: "Not stored separately by this version: used as Purchase Date when that is blank.", stored: false },
  { key: "purchaseDate", header: "Purchase Date", help: "Optional, default today. Not in the future." },
  { key: "dueDate", header: "Due Date", help: "Optional credit due date." },
  { key: "medicineName", header: "Medicine Name", required: "* or SKU", help: "An existing medicine (add new ones with the Medicines & Stock template)." },
  { key: "sku", header: "SKU", help: "Optional; matched first." },
  { key: "batchNumber", header: "Batch No.", required: "*", help: "Required.", aliases: ["batch", "batchnumber"] },
  { key: "expiryDate", header: "Expiry Date", required: "*", help: "YYYY-MM-DD or DD/MM/YYYY.", aliases: ["expiry", "expdate"] },
  { key: "quantity", header: "Quantity", required: "*", help: "PAID quantity, whole number > 0.", aliases: ["qty"] },
  { key: "freeQuantity", header: "Free Quantity", help: "Free / bonus units ≥ 0 (stock only, not payable).", aliases: ["freeqty", "bonus"] },
  { key: "purchasePrice", header: "Purchase Price", required: "*", help: "Per paid unit, ≥ 0.", aliases: ["costprice", "purchaserate"] },
  { key: "mrp", header: "MRP", help: "Optional. Maximum retail price per unit (stored separately from the selling price)." },
  { key: "sellingPrice", header: "Selling Price", help: "Optional. Blank = Purchase Price.", aliases: ["sellingrate", "saleprice"] },
  { key: "discount", header: "Discount", help: "Line discount in Rs." },
  { key: "vatAmount", header: "VAT/Tax Amount", help: "Line VAT in Rs." },
  { key: "paidAmount", header: "Paid Amount", help: "First row of each invoice only. Paid at purchase; applied to the oldest dues first (FIFO), with a receipt." },
  { key: "paymentMethod", header: "Payment Method", help: "CASH, BANK, CHEQUE, WALLET or CARD — required when Paid Amount > 0." },
  { key: "paymentReference", header: "Payment Reference", help: "Optional." },
];

export const DATASET_COLUMNS: Record<ImportDataset, ColumnDef[]> = { MEDICINES, SUPPLIERS, CUSTOMERS, PURCHASES };

export type MappedRow = { rowNo: number; values: Record<string, string> };
export type HeaderResult = { rows: MappedRow[]; unknown: string[]; missingRequired: string[]; duplicateHeadings: string[] };

/** Match the heading row and turn data rows into { key: value } (blank rows skipped). */
export function mapRows(dataset: ImportDataset, table: string[][]): HeaderResult {
  const cols = DATASET_COLUMNS[dataset];
  const byKey = new Map<string, ColumnDef>();
  for (const c of cols) {
    byKey.set(headerKey(c.header), c);
    for (const a of c.aliases ?? []) byKey.set(a, c);
  }
  // The heading row: the first non-empty row.
  let h = 0;
  while (h < table.length && table[h].every((c) => (c ?? "").trim() === "")) h++;
  const heading = table[h] ?? [];
  const unknown: string[] = [];
  const duplicateHeadings: string[] = [];
  const colIndex = new Map<string, number>();
  heading.forEach((raw, i) => {
    const label = (raw ?? "").trim();
    if (!label) return;
    const def = byKey.get(headerKey(label));
    if (!def) return void unknown.push(label);
    if (colIndex.has(def.key)) return void duplicateHeadings.push(label);
    colIndex.set(def.key, i);
  });
  const missingRequired = cols
    .filter((c) => c.required === "*" && !colIndex.has(c.key))
    .filter((c) => !(dataset === "PURCHASES" && c.key === "medicineName" && colIndex.has("sku")))
    .map((c) => c.header);
  const rows: MappedRow[] = [];
  for (let r = h + 1; r < table.length; r++) {
    const cells = table[r] ?? [];
    if (cells.every((c) => (c ?? "").trim() === "")) continue;
    const values: Record<string, string> = {};
    for (const [key, i] of colIndex) values[key] = (cells[i] ?? "").trim();
    rows.push({ rowNo: r + 1, values });
  }
  return { rows, unknown, missingRequired, duplicateHeadings };
}
