// Exports (IMPORT_EXPORT_SPEC §3): visible headings, amounts with 2 decimals, dates as
// YYYY-MM-DD. Every query runs through the pharmacy-scoped client, so an export can only
// contain the signed-in pharmacy's own rows. Cost columns (purchase price, stock value)
// appear only for users allowed to see cost — the same rule as the screens.
import type { Prisma } from "@prisma/client";
import { purchaseRef, formatDocNo } from "@/lib/supplier-ledger";
import { fromPaisa, toPaisa } from "@/lib/money";
import type { ModuleKey } from "@/lib/permissions";
import { DATASET_COLUMNS, type ImportDataset } from "./datasets";
import type { Cell } from "./csv";

type Db = Prisma.TransactionClient;
export type ExportTable = { headers: string[]; rows: Cell[][] };
export type ExportRange = { from: Date | null; to: Date | null };

export type ExportDataset =
  | "medicines" | "stock" | "stock-movements" | "purchases" | "purchase-returns"
  | "suppliers" | "supplier-payments" | "sales" | "sales-returns" | "customers";

export const EXPORTS: Record<ExportDataset, { label: string; module: ModuleKey; dated: boolean; note?: string }> = {
  medicines: { label: "Medicines & Stock", module: "medicines", dated: false, note: "Re-importable with the Medicines & Stock template (as opening stock). Batches with no stock left are in the Stock export." },
  stock: { label: "Stock (current)", module: "stock", dated: false },
  "stock-movements": { label: "Stock Movements", module: "stock", dated: true },
  purchases: { label: "Purchases", module: "purchases", dated: true },
  "purchase-returns": { label: "Purchase Returns", module: "purchaseReturns", dated: true },
  suppliers: { label: "Suppliers", module: "suppliers", dated: false },
  "supplier-payments": { label: "Supplier Payments & Allocations", module: "supplierPayments", dated: true },
  sales: { label: "Sales", module: "salesHistory", dated: true },
  "sales-returns": { label: "Sales Returns", module: "returns", dated: true },
  customers: { label: "Customers", module: "customers", dated: false },
};
export const EXPORT_DATASETS = Object.keys(EXPORTS) as ExportDataset[];

const d = (x: Date | null | undefined) => (x ? x.toISOString().slice(0, 10) : "");
const m = (x: number | null | undefined) => (x == null ? null : Math.round(x * 100) / 100);
const between = (field: string, r: ExportRange) =>
  r.from || r.to ? { [field]: { ...(r.from ? { gte: r.from } : {}), ...(r.to ? { lte: r.to } : {}) } } : {};
const MAX = 100_000;

function daysTo(expiry: Date, now: Date) {
  return Math.floor((Date.UTC(expiry.getUTCFullYear(), expiry.getUTCMonth(), expiry.getUTCDate()) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86_400_000);
}

async function medicinesExport(db: Db, cost: boolean): Promise<ExportTable> {
  // Exactly the import template's stored columns (so the file can be imported again).
  const cols = DATASET_COLUMNS.MEDICINES.filter((c) => c.stored !== false && !["totalReceived", "discount", "vatAmount", "invoiceNo", "purchaseDate"].includes(c.key));
  const headers = cols.filter((c) => cost || c.key !== "purchasePrice").map((c) => c.header);
  const meds = await db.medicine.findMany({
    orderBy: [{ name: "asc" }, { id: "asc" }],
    include: { batches: { where: { quantity: { gt: 0 } }, orderBy: { expiryDate: "asc" }, include: { supplier: { select: { name: true } } } } },
    take: MAX,
  });
  const rows: Cell[][] = [];
  for (const med of meds) {
    const base: Record<string, Cell> = {
      name: med.name, genericName: med.genericName, manufacturer: med.manufacturer, category: med.category, strength: med.strength,
      dosageForm: med.dosageForm, unit: med.unit, sku: med.sku, barcode: med.barcode, minStock: med.minStock, reorderLevel: med.reorderLevel,
    };
    const batches = med.batches.length ? med.batches : [null];
    for (const b of batches) {
      const v: Record<string, Cell> = {
        ...base,
        ...(b ? { batchNumber: b.batchNumber, expiryDate: d(b.expiryDate), quantity: b.quantity, freeQuantity: 0, purchasePrice: m(b.purchaseRate), sellingPrice: m(b.sellingRate), mrp: b.mrp != null ? m(b.mrp) : "", supplier: b.supplier?.name ?? "" } : {}),
      };
      rows.push(cols.filter((c) => cost || c.key !== "purchasePrice").map((c) => v[c.key] ?? ""));
    }
  }
  return { headers, rows };
}

async function stockExport(db: Db, cost: boolean): Promise<ExportTable> {
  const now = new Date();
  const batches = await db.medicineBatch.findMany({
    orderBy: [{ expiryDate: "asc" }, { id: "asc" }],
    include: { medicine: { select: { name: true, genericName: true, sku: true, minStock: true } }, supplier: { select: { name: true } } },
    take: MAX,
  });
  const totals = new Map<number, number>();
  for (const b of batches) totals.set(b.medicineId, (totals.get(b.medicineId) ?? 0) + b.quantity);
  const headers = ["Medicine Name", "Generic Name", "SKU", "Batch No.", "Expiry Date", "Days to Expiry", "Quantity", ...(cost ? ["Purchase Price"] : []), "Selling Price", "MRP", ...(cost ? ["Stock Value (cost)"] : []), "Supplier", "Status"];
  const rows = batches.map((b) => {
    const days = daysTo(b.expiryDate, now);
    const status = days < 0 ? "Expired" : days <= 90 ? "Near expiry" : (totals.get(b.medicineId) ?? 0) <= b.medicine.minStock ? "Low" : b.mrp != null && toPaisa(b.sellingRate) > toPaisa(b.mrp) ? "Price above MRP" : "OK";
    return [
      b.medicine.name, b.medicine.genericName, b.medicine.sku, b.batchNumber, d(b.expiryDate), days, b.quantity,
      ...(cost ? [m(b.purchaseRate)] : []), m(b.sellingRate), b.mrp != null ? m(b.mrp) : "", ...(cost ? [fromPaisa(b.quantity * toPaisa(b.purchaseRate))] : []), b.supplier?.name ?? "", status,
    ];
  });
  return { headers, rows };
}

async function movementsExport(db: Db, r: ExportRange): Promise<ExportTable> {
  const list = await db.stockTransaction.findMany({
    where: between("createdAt", r),
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { batch: { select: { batchNumber: true, medicine: { select: { name: true, sku: true } } } }, supplier: { select: { name: true } }, customer: { select: { name: true } }, user: { select: { username: true } } },
    take: MAX,
  });
  return {
    headers: ["Date", "Medicine Name", "SKU", "Batch No.", "Type", "Quantity In", "Quantity Out", "Balance After", "Reference", "Supplier", "Customer", "User"],
    rows: list.map((t) => [
      d(t.createdAt), t.batch.medicine.name, t.batch.medicine.sku, t.batch.batchNumber, t.type, t.quantityIn, t.quantityOut, t.balanceAfter, t.reference,
      t.supplier?.name ?? "", t.customer?.name ?? "", t.user?.username ?? "",
    ]),
  };
}

async function purchasesExport(db: Db, r: ExportRange): Promise<ExportTable> {
  const list = await db.purchase.findMany({
    where: between("purchaseDate", r),
    orderBy: [{ purchaseDate: "asc" }, { id: "asc" }],
    include: { supplier: { select: { name: true } }, items: { include: { medicine: { select: { name: true, genericName: true, sku: true } }, batch: { select: { batchNumber: true, expiryDate: true } } } } },
    take: MAX,
  });
  const rows: Cell[][] = [];
  for (const p of list) {
    const due = fromPaisa(Math.max(0, toPaisa(p.totalAmount) - toPaisa(p.paidAmount) - toPaisa(p.returnedAmount)));
    for (const it of p.items) {
      rows.push([
        purchaseRef(p), p.supplier?.name ?? "", p.invoiceNo, d(p.purchaseDate), d(p.creditDueDate), p.paymentType, p.status,
        it.medicine.name, it.medicine.genericName, it.medicine.sku, it.batch.batchNumber, d(it.batch.expiryDate),
        it.quantity, it.freeQuantity, it.quantity + it.freeQuantity, m(it.purchaseRate), m(it.sellingRate), it.mrp != null ? m(it.mrp) : "", m(it.discount), m(it.vat), m(it.amount),
        m(p.totalAmount), m(p.paidAmount), m(p.returnedAmount), p.status === "CANCELLED" ? 0 : due,
      ]);
    }
  }
  return {
    headers: ["Purchase Ref", "Supplier", "Invoice Number", "Purchase Date", "Due Date", "Payment Type", "Status", "Medicine Name", "Generic Name", "SKU", "Batch No.", "Expiry Date", "Quantity", "Free Quantity", "Total Received Quantity", "Purchase Price", "Selling Price", "MRP", "Discount", "VAT/Tax", "Line Total", "Invoice Total", "Paid", "Returned", "Due"],
    rows,
  };
}

async function purchaseReturnsExport(db: Db, r: ExportRange): Promise<ExportTable> {
  const list = await db.purchaseReturn.findMany({
    where: between("returnDate", r),
    orderBy: [{ returnDate: "asc" }, { id: "asc" }],
    include: { supplier: { select: { name: true } }, purchase: { select: { id: true, invoiceNo: true } }, items: { include: { medicine: { select: { name: true, sku: true } }, batch: { select: { batchNumber: true } } } } },
    take: MAX,
  });
  const rows: Cell[][] = [];
  for (const pr of list) {
    for (const it of pr.items) {
      rows.push([
        pr.returnNo ?? formatDocNo("PRN", pr.id), d(pr.returnDate), pr.supplier?.name ?? "", pr.purchase ? purchaseRef(pr.purchase) : "",
        it.medicine.name, it.medicine.sku, it.batch.batchNumber, it.quantity, m(it.unitCredit ?? it.purchaseRate), m(it.amount), pr.reason,
      ]);
    }
  }
  return { headers: ["Return No.", "Date", "Supplier", "Original Invoice", "Medicine Name", "SKU", "Batch No.", "Quantity", "Credit per Unit", "Credit Amount", "Reason"], rows };
}

async function suppliersExport(db: Db): Promise<ExportTable> {
  const list = await db.supplier.findMany({ orderBy: [{ name: "asc" }, { id: "asc" }], take: MAX });
  return {
    headers: ["Supplier Name", "Contact Person", "Phone", "Email", "Address", "PAN", "VAT No.", "Registration No.", "Payment Terms", "Opening Balance", "Outstanding Due", "Supplier Advance", "Active", "Notes"],
    rows: list.map((s) => {
      const bal = toPaisa(s.dueAmount); // positive = payable, negative = advance
      return [s.name, s.contactPerson, s.phone, s.email, s.address, s.pan ?? s.panVat, s.vatNo, s.regNo, s.paymentTerms, m(s.openingBalance), fromPaisa(Math.max(0, bal)), fromPaisa(Math.max(0, -bal)), s.isActive, s.notes];
    }),
  };
}

async function supplierPaymentsExport(db: Db, r: ExportRange): Promise<ExportTable> {
  const list = await db.supplierPayment.findMany({
    where: between("paidDate", r),
    orderBy: [{ paidDate: "asc" }, { id: "asc" }],
    include: {
      supplier: { select: { name: true } }, createdBy: { select: { username: true } },
      allocations: { where: { releasedAt: null }, include: { purchase: { select: { id: true, invoiceNo: true } } }, orderBy: { id: "asc" } },
    },
    take: MAX,
  });
  const rows: Cell[][] = [];
  for (const p of list) {
    const allocated = p.allocations.reduce((n, a) => n + toPaisa(a.amount), 0);
    const advance = p.status === "VOIDED" ? 0 : fromPaisa(Math.max(0, toPaisa(p.amount) - allocated));
    const base = [p.paymentNo ?? formatDocNo("SPR", p.id), d(p.paidDate), p.supplier.name, p.method, p.reference, m(p.amount), p.status, p.voidReason, p.createdBy?.username ?? ""];
    if (!p.allocations.length) rows.push([...base, "", null, advance]);
    p.allocations.forEach((a, i) => rows.push([...base, a.purchase ? purchaseRef(a.purchase) : "Opening balance", m(a.amount), i === 0 ? advance : null]));
  }
  return { headers: ["Receipt No.", "Payment Date", "Supplier", "Method", "Reference", "Amount", "Status", "Void Reason", "Recorded By", "Applied To", "Applied Amount", "Kept as Advance"], rows };
}

async function salesExport(db: Db, r: ExportRange): Promise<ExportTable> {
  const list = await db.sale.findMany({
    where: between("saleDate", r),
    orderBy: [{ saleDate: "asc" }, { id: "asc" }],
    include: { customer: { select: { name: true } }, cashier: { select: { username: true } }, items: { include: { medicine: { select: { name: true, sku: true } }, batch: { select: { batchNumber: true } } } } },
    take: MAX,
  });
  const rows: Cell[][] = [];
  for (const s of list) {
    const due = fromPaisa(Math.max(0, toPaisa(s.total) - toPaisa(s.paid)));
    for (const it of s.items) {
      rows.push([
        s.invoiceNo, d(s.saleDate), s.customer?.name ?? "", s.cashier.username, s.paymentMethod, it.medicine.name, it.medicine.sku, it.batch.batchNumber,
        it.quantity, m(it.sellingRate), m(it.discount), m(it.amount), m(s.tax), m(s.total), m(Math.min(s.paid, s.total)), due, s.cancelled ? "Cancelled" : "Completed",
      ]);
    }
  }
  return { headers: ["Invoice No.", "Date", "Customer", "Cashier", "Payment Method", "Medicine Name", "SKU", "Batch No.", "Quantity", "Selling Price", "Discount", "Line Total", "Invoice VAT/Tax", "Invoice Total", "Paid", "Due", "Status"], rows };
}

async function salesReturnsExport(db: Db, r: ExportRange): Promise<ExportTable> {
  const list = await db.return.findMany({
    where: between("returnDate", r),
    orderBy: [{ returnDate: "asc" }, { id: "asc" }],
    include: { sale: { select: { invoiceNo: true, customer: { select: { name: true } } } }, items: { include: { saleItem: { include: { medicine: { select: { name: true } }, batch: { select: { batchNumber: true } } } } } } },
    take: MAX,
  });
  const rows: Cell[][] = [];
  for (const rt of list) {
    for (const it of rt.items) {
      rows.push([`RET-${String(rt.id).padStart(5, "0")}`, d(rt.returnDate), rt.sale.invoiceNo, rt.sale.customer?.name ?? "", it.saleItem.medicine.name, it.saleItem.batch.batchNumber, it.quantity, m(it.amount), rt.reason]);
    }
  }
  return { headers: ["Return No.", "Date", "Original Invoice", "Customer", "Medicine Name", "Batch No.", "Quantity", "Amount", "Reason"], rows };
}

async function customersExport(db: Db): Promise<ExportTable> {
  const list = await db.customer.findMany({ orderBy: [{ name: "asc" }, { id: "asc" }], take: MAX });
  return {
    headers: ["Customer Name", "Phone", "Email", "Address", "PAN/VAT", "Opening Balance", "Outstanding Due", "Active"],
    rows: list.map((c) => [c.name, c.phone, c.email, c.address, c.panVat, m(c.openingBalance), m(c.dueAmount), c.isActive]),
  };
}

export async function buildExport(db: Db, dataset: ExportDataset, opts: { cost: boolean; range: ExportRange }): Promise<ExportTable> {
  switch (dataset) {
    case "medicines": return medicinesExport(db, opts.cost);
    case "stock": return stockExport(db, opts.cost);
    case "stock-movements": return movementsExport(db, opts.range);
    case "purchases": return purchasesExport(db, opts.range);
    case "purchase-returns": return purchaseReturnsExport(db, opts.range);
    case "suppliers": return suppliersExport(db);
    case "supplier-payments": return supplierPaymentsExport(db, opts.range);
    case "sales": return salesExport(db, opts.range);
    case "sales-returns": return salesReturnsExport(db, opts.range);
    case "customers": return customersExport(db);
  }
}

/** Template: the stored columns as headings; an Excel template also has a Help sheet. */
export function templateTable(dataset: ImportDataset) {
  const cols = DATASET_COLUMNS[dataset].filter((c) => c.stored !== false);
  return {
    headers: cols.map((c) => c.header),
    help: DATASET_COLUMNS[dataset].map((c) => [c.header, c.required ?? "", c.help] as Cell[]),
  };
}
