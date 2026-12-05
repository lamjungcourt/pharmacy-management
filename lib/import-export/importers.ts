// Import analysis (preview) and commit for the four templates (IMPORT_EXPORT_SPEC §2).
//
// analyze() reads only; it decides, for every row, OK / DUPLICATE / ERROR with exact
// messages, and builds a plan. commit() runs inside ONE transaction and re-analyzes
// first (the data may have changed since the preview), then saves through the same
// code paths as the app's own screens:
//   * purchases  -> createPurchaseInTx (Purchases page): batch stock, StockTransaction,
//                   supplier ledger, FIFO, up-front payment receipt;
//   * opening stock -> the Medicines page "opening stock" rule: batch + StockTransaction,
//                   no purchase and no amount owed;
//   * suppliers  -> create + rebalanceSupplier (opening balance enters the ledger).
// The client passed in is always the pharmacy-scoped client (lib/tenant.ts), so every
// look-up and write stays inside the importing pharmacy.
import type { Prisma } from "@prisma/client";
import { createPurchaseInTx, checkPurchaseInput } from "@/lib/purchase-create";
import { computePurchaseTotals } from "@/lib/purchase-service";
import { lockSupplier, rebalanceSupplier } from "@/lib/supplier-ledger";
import { nextDocNumber, formatSku } from "@/lib/doc-sequence";
import { parseOrThrow } from "@/lib/validation/common";
import { purchaseCreateInput } from "@/lib/validation/purchase";
import { toPaisa } from "@/lib/money";
import { httpError } from "@/lib/api-error";
import { DATASET_COLUMNS, type ImportDataset, type MappedRow } from "./datasets";
import { dateValue, isBlank, money, norm, text, todayYmd, wholeNumber, yesNo, type Parsed } from "./values";

type Tx = Prisma.TransactionClient;

export type RowStatus = "OK" | "DUPLICATE" | "ERROR";
export type PreviewRow = {
  rowNo: number;
  status: RowStatus;
  action: string;
  messages: string[];
  warnings: string[];
  values: Record<string, string>;
};
export type ImportOptions = { createMissingSuppliers?: boolean; updateEmptyFields?: boolean };
export type ImportSummary = {
  rows: number;
  ok: number;
  errors: number;
  duplicates: number;
  warnings: number;
  willCreate: Record<string, number>;
  willUpdate: Record<string, number>;
  stockUnits: number;
  purchaseTotal: number;
};
export type Analysis = { rows: PreviewRow[]; summary: ImportSummary; plan: Plan };

// ------------------------------------------------------------------ helpers
class RowCtx {
  messages: string[] = [];
  warnings: string[] = [];
  constructor(public row: MappedRow, private dataset: ImportDataset) {}
  get(key: string) {
    return this.row.values[key];
  }
  header(key: string) {
    return DATASET_COLUMNS[this.dataset].find((c) => c.key === key)?.header ?? key;
  }
  take<T>(key: string, p: Parsed<T>): T | undefined {
    if (p.ok) return p.value;
    this.messages.push(`${this.header(key)}: ${p.error}`);
    return undefined;
  }
  unstored() {
    for (const c of DATASET_COLUMNS[this.dataset]) {
      if (c.stored === false && !isBlank(this.get(c.key))) this.warnings.push(`${c.header} '${this.get(c.key)}' is not stored by this version and is ignored`);
    }
  }
}

const ymdOf = (d: Date) => d.toISOString().slice(0, 10);
const nullEq = (a: string | null | undefined, b: string | null | undefined) => norm(a) === norm(b);

function summarize(rows: PreviewRow[], extra: Partial<ImportSummary>): ImportSummary {
  return {
    rows: rows.length,
    ok: rows.filter((r) => r.status === "OK").length,
    errors: rows.filter((r) => r.status === "ERROR").length,
    duplicates: rows.filter((r) => r.status === "DUPLICATE").length,
    warnings: rows.reduce((n, r) => n + r.warnings.length, 0),
    willCreate: {},
    willUpdate: {},
    stockUnits: 0,
    purchaseTotal: 0,
    ...extra,
  };
}

// ------------------------------------------------------------------ plan types
type MedMaster = {
  name: string;
  genericName: string | null;
  manufacturer: string | null;
  category: string | null;
  strength: string | null;
  dosageForm: string | null;
  unit: string | null;
  sku: string | null;
  barcode: string | null;
  minStock: number | null;
  reorderLevel: number | null;
};
type StockLine = {
  batchNumber: string;
  expiryDate: string;
  quantity: number;
  freeQuantity: number;
  purchaseRate: number;
  sellingRate: number;
  mrp: number | null;
  discount: number;
  vat: number;
};
type MedicineRowPlan = {
  rowNo: number;
  medKey: string; // "E:<id>" existing or "N:<name|strength|manufacturer>" new
  master: MedMaster;
  stock: StockLine | null;
  mode: "MASTER" | "OPENING" | "PURCHASE";
  supplierKey: string | null; // normalised supplier name
  groupKey: string | null; // purchase group
  purchaseDate: string;
  fillEmpty: Partial<MedMaster> | null;
};
type PurchaseGroup = {
  key: string;
  supplierKey: string;
  supplierName: string;
  invoiceNo: string;
  purchaseDate: string;
  dueDate: string | null;
  paidAmount: number;
  paymentMethod: string | null;
  paymentReference: string | null;
  rowNos: number[];
};
type SupplierRowPlan = {
  rowNo: number;
  data: {
    name: string;
    contactPerson: string | null;
    phone: string | null;
    email: string | null;
    address: string | null;
    pan: string | null;
    vatNo: string | null;
    regNo: string | null;
    paymentTerms: string | null;
    openingBalance: number;
    notes: string | null;
    isActive: boolean;
  };
};
type CustomerRowPlan = {
  rowNo: number;
  data: { name: string; phone: string | null; email: string | null; address: string | null; panVat: string | null; openingBalance: number; isActive: boolean };
};
type PurchaseLinePlan = { rowNo: number; medicineId: number; stock: StockLine; groupKey: string };

export type Plan =
  | {
      dataset: "MEDICINES";
      rows: MedicineRowPlan[];
      newSuppliers: string[]; // display names, by normalised key order
      groups: PurchaseGroup[];
    }
  | { dataset: "SUPPLIERS"; rows: SupplierRowPlan[] }
  | { dataset: "CUSTOMERS"; rows: CustomerRowPlan[] }
  | { dataset: "PURCHASES"; lines: PurchaseLinePlan[]; groups: PurchaseGroup[]; newSuppliers: string[] };

// ------------------------------------------------------------------ shared look-ups
async function loadSuppliers(tx: Tx) {
  const list = await tx.supplier.findMany({ select: { id: true, name: true, isActive: true, pan: true } });
  const byName = new Map<string, (typeof list)[number]>();
  for (const s of list) if (!byName.has(norm(s.name))) byName.set(norm(s.name), s);
  return { list, byName };
}

/** Parse one stock line (Batch … Selling / Discount / VAT). */
function parseStock(c: RowCtx, opts: { purchase: boolean }): StockLine | null {
  const batchNumber = c.take("batchNumber", text(c.get("batchNumber"), 100));
  if (!batchNumber) c.messages.push(`${c.header("batchNumber")}: is required`);
  const expiryDate = c.take("expiryDate", dateValue(c.get("expiryDate")));
  const quantity = c.take("quantity", wholeNumber(c.get("quantity"), { min: 1 }));
  const freeQuantity = c.take("freeQuantity", wholeNumber(c.get("freeQuantity"), { min: 0, allowBlank: true, blankAs: 0 }));
  const totalReceived = c.take("totalReceived", wholeNumber(c.get("totalReceived"), { min: 0, allowBlank: true }));
  const purchaseRate = c.take("purchasePrice", money(c.get("purchasePrice")));
  const selling = c.take("sellingPrice", money(c.get("sellingPrice"), { allowBlank: true }));
  const mrp = c.take("mrp", money(c.get("mrp"), { allowBlank: true }));
  const discount = c.take("discount", money(c.get("discount"), { allowBlank: true, blankAs: 0 }));
  const vat = c.take("vatAmount", money(c.get("vatAmount"), { allowBlank: true, blankAs: 0 }));
  if (quantity != null && freeQuantity != null && totalReceived != null && totalReceived !== quantity + freeQuantity) {
    c.messages.push(`Total Received Quantity: ${totalReceived} is not Quantity ${quantity} + Free Quantity ${freeQuantity}`);
  }
  if (quantity != null && purchaseRate != null && discount != null && toPaisa(discount) > toPaisa(quantity * purchaseRate)) {
    c.messages.push(`Discount: ${discount} is more than Quantity × Purchase Price (${(quantity * purchaseRate).toFixed(2)})`);
  }
  if (!opts.purchase && ((discount ?? 0) > 0 || (vat ?? 0) > 0)) {
    c.messages.push("Discount and VAT/Tax Amount apply only to purchase rows (rows with a Supplier and Invoice Number)");
  }
  if (expiryDate && expiryDate < todayYmd()) c.warnings.push(`Expiry Date ${expiryDate} is already past (stock is added as expired)`);
  if (!batchNumber || !expiryDate || quantity == null || freeQuantity == null || purchaseRate == null || discount == null || vat == null) return null;
  if (selling === undefined || mrp === undefined) return null;
  const sellingRate = selling ?? purchaseRate;
  // Flag (do not block) a selling price above MRP until the legal rule is confirmed.
  if (mrp != null && toPaisa(sellingRate) > toPaisa(mrp)) c.warnings.push(`Selling Price ${sellingRate} is above MRP ${mrp}`);
  return { batchNumber, expiryDate, quantity, freeQuantity, purchaseRate, sellingRate, mrp: mrp ?? null, discount, vat };
}

function purchaseDateOf(c: RowCtx, key = "purchaseDate"): string | undefined {
  const d = c.take(key, dateValue(c.get(key), { allowBlank: true }));
  if (d === undefined) return undefined;
  const v = d ?? todayYmd();
  if (v > todayYmd()) {
    c.messages.push(`${c.header(key)}: ${v} is in the future`);
    return undefined;
  }
  return v;
}

/** Existing invoices for the suppliers involved: "supplierId|invoice(lower)". */
async function existingInvoices(tx: Tx, supplierIds: number[]) {
  if (!supplierIds.length) return new Set<string>();
  const rows = await tx.purchase.findMany({ where: { supplierId: { in: supplierIds }, invoiceNo: { not: null } }, select: { supplierId: true, invoiceNo: true } });
  return new Set(rows.map((r) => `${r.supplierId}|${norm(r.invoiceNo)}`));
}

/** Mark every row of a purchase group as failed when one of its rows fails. */
function failWholeGroups(rows: PreviewRow[], groupOf: Map<number, string>, label: (g: string) => string) {
  const bad = new Set<string>();
  for (const r of rows) {
    const g = groupOf.get(r.rowNo);
    if (g && r.status === "ERROR") bad.add(g);
  }
  for (const r of rows) {
    const g = groupOf.get(r.rowNo);
    if (g && bad.has(g) && r.status !== "ERROR") {
      r.status = "ERROR";
      r.messages.push(`Another row of ${label(g)} has an error, so the whole invoice is skipped`);
    }
  }
  return bad;
}

// ------------------------------------------------------------------ MEDICINES & STOCK
async function analyzeMedicines(tx: Tx, input: MappedRow[], options: ImportOptions): Promise<Analysis> {
  const meds = await tx.medicine.findMany({
    select: { id: true, name: true, genericName: true, manufacturer: true, category: true, strength: true, dosageForm: true, unit: true, sku: true, barcode: true, isActive: true },
  });
  const bySku = new Map(meds.map((m) => [norm(m.sku), m]));
  const byBarcode = new Map(meds.filter((m) => m.barcode).map((m) => [norm(m.barcode), m]));
  const byTriple = new Map<string, (typeof meds)[number]>();
  for (const m of meds) {
    const k = `${norm(m.name)}|${norm(m.strength)}|${norm(m.manufacturer)}`;
    if (!byTriple.has(k)) byTriple.set(k, m);
  }
  const batches = await tx.medicineBatch.findMany({ select: { medicineId: true, batchNumber: true, expiryDate: true } });
  const batchExpiry = new Map(batches.map((b) => [`${b.medicineId}|${norm(b.batchNumber)}`, ymdOf(b.expiryDate)]));
  const suppliers = await loadSuppliers(tx);

  const out: PreviewRow[] = [];
  const plans: MedicineRowPlan[] = [];
  const firstMaster = new Map<string, { rowNo: number; master: MedMaster }>();
  const newSkuOwner = new Map<string, string>(); // sku -> medKey (new medicines)
  const newBarcodeOwner = new Map<string, string>();
  const fileBatch = new Map<string, { expiry: string; rowNo: number }>();
  const groups = new Map<string, PurchaseGroup>();
  const groupOf = new Map<number, string>();
  const newSuppliers: string[] = [];
  const masterOnlySeen = new Set<string>();

  for (const row of input) {
    const c = new RowCtx(row, "MEDICINES");
    c.unstored();
    const name = c.take("name", text(c.get("name"), 200));
    if (!name && !c.messages.length) c.messages.push("Medicine Name: is required");
    const master: MedMaster = {
      name: name ?? "",
      genericName: c.take("genericName", text(c.get("genericName"), 200)) ?? null,
      manufacturer: c.take("manufacturer", text(c.get("manufacturer"), 200)) ?? null,
      category: c.take("category", text(c.get("category"), 100)) ?? null,
      strength: c.take("strength", text(c.get("strength"), 100)) ?? null,
      dosageForm: c.take("dosageForm", text(c.get("dosageForm"), 100)) ?? null,
      unit: c.take("unit", text(c.get("unit"), 50)) ?? null,
      sku: c.take("sku", text(c.get("sku"), 100)) ?? null,
      barcode: c.take("barcode", text(c.get("barcode"), 100)) ?? null,
      minStock: c.take("minStock", wholeNumber(c.get("minStock"), { min: 0, allowBlank: true })) ?? null,
      reorderLevel: c.take("reorderLevel", wholeNumber(c.get("reorderLevel"), { min: 0, allowBlank: true })) ?? null,
    };
    const stockKeys = ["batchNumber", "expiryDate", "quantity", "freeQuantity", "totalReceived", "purchasePrice", "mrp", "sellingPrice", "discount", "vatAmount"];
    const hasStock = stockKeys.some((k) => !isBlank(c.get(k)));
    const supplierName = c.take("supplier", text(c.get("supplier"), 200)) ?? null;
    const invoiceNo = c.take("invoiceNo", text(c.get("invoiceNo"), 100)) ?? null;
    if (invoiceNo && !supplierName) c.messages.push("Invoice Number: needs a Supplier (rows with an invoice are recorded as a purchase from that supplier)");
    if ((supplierName || invoiceNo || !isBlank(c.get("purchaseDate"))) && !hasStock) {
      c.messages.push("Supplier / Invoice Number / Purchase Date need the stock columns (Batch No., Expiry Date, Quantity, Purchase Price)");
    }
    const mode: MedicineRowPlan["mode"] = !hasStock ? "MASTER" : invoiceNo && supplierName ? "PURCHASE" : "OPENING";
    const stock = hasStock ? parseStock(c, { purchase: mode === "PURCHASE" }) : null;
    const purchaseDate = hasStock ? purchaseDateOf(c) : todayYmd();

    // ---- which medicine is it? SKU, then barcode, then name + strength + manufacturer
    let existing: (typeof meds)[number] | undefined;
    let how = "";
    if (name) {
      const triple = `${norm(name)}|${norm(master.strength)}|${norm(master.manufacturer)}`;
      if (master.sku && bySku.has(norm(master.sku))) {
        existing = bySku.get(norm(master.sku));
        how = "SKU";
      } else if (master.barcode && byBarcode.has(norm(master.barcode))) {
        existing = byBarcode.get(norm(master.barcode));
        how = "barcode";
      } else if (byTriple.has(triple)) {
        existing = byTriple.get(triple);
        how = "name";
      }
      if (existing) {
        if (how !== "name" && norm(existing.name) !== norm(name)) {
          c.messages.push(`${how === "SKU" ? "SKU" : "Barcode"} '${how === "SKU" ? master.sku : master.barcode}' belongs to '${existing.name}', not '${name}'`);
        }
        if (master.sku && norm(master.sku) !== norm(existing.sku)) {
          c.messages.push(`SKU: '${master.sku}' differs from the existing medicine's SKU '${existing.sku}' (an existing SKU is never changed)`);
        }
        if (master.barcode && existing.barcode && norm(master.barcode) !== norm(existing.barcode)) {
          c.messages.push(`Barcode: '${master.barcode}' differs from the existing medicine's barcode '${existing.barcode}'`);
        }
        if (master.barcode && !existing.barcode && byBarcode.has(norm(master.barcode)) && byBarcode.get(norm(master.barcode))!.id !== existing.id) {
          c.messages.push(`Barcode: '${master.barcode}' already belongs to '${byBarcode.get(norm(master.barcode))!.name}'`);
        }
      }
    }
    // A new medicine is identified by its SKU (or barcode) when given — so a later row
    // with the same SKU is the same medicine — otherwise by name + strength + manufacturer.
    const tripleKey = `N:${norm(name)}|${norm(master.strength)}|${norm(master.manufacturer)}`;
    const medKey = existing
      ? `E:${existing.id}`
      : (master.sku && newSkuOwner.get(norm(master.sku))) || (master.barcode && newBarcodeOwner.get(norm(master.barcode))) || tripleKey;

    // ---- the same medicine twice in the file: merge when the master fields agree
    const first = firstMaster.get(medKey);
    if (first && name) {
      if (norm(first.master.name) !== norm(name)) c.messages.push(`Same SKU / barcode as row ${first.rowNo} but a different Medicine Name: '${name}' vs '${first.master.name}'`);
      const fields: (keyof MedMaster)[] = ["genericName", "manufacturer", "category", "strength", "dosageForm", "unit", "sku", "barcode", "minStock", "reorderLevel"];
      for (const f of fields) {
        const a = first.master[f];
        const b = master[f];
        if (a != null && b != null && norm(String(a)) !== norm(String(b))) {
          c.messages.push(`Same medicine as row ${first.rowNo} but a different ${f === "sku" ? "SKU" : f}: '${b}' vs '${a}'`);
        }
      }
    } else if (name) {
      firstMaster.set(medKey, { rowNo: row.rowNo, master });
      if (!existing) {
        if (master.sku) {
          const owner = newSkuOwner.get(norm(master.sku));
          if (owner && owner !== medKey) c.messages.push(`SKU: '${master.sku}' is used by another new medicine in this file`);
          newSkuOwner.set(norm(master.sku), medKey);
        }
        if (master.barcode) {
          const owner = newBarcodeOwner.get(norm(master.barcode));
          if (owner && owner !== medKey) c.messages.push(`Barcode: '${master.barcode}' is used by another new medicine in this file`);
          newBarcodeOwner.set(norm(master.barcode), medKey);
        }
      }
    }

    // ---- batch: an existing batch keeps its expiry (never silently changed)
    if (stock && name) {
      if (existing) {
        const exp = batchExpiry.get(`${existing.id}|${norm(stock.batchNumber)}`);
        if (exp && exp !== stock.expiryDate) c.messages.push(`Expiry Date: batch ${stock.batchNumber} already exists with expiry ${exp}, not ${stock.expiryDate}`);
      }
      const fb = `${medKey}|${norm(stock.batchNumber)}`;
      const seen = fileBatch.get(fb);
      if (seen && seen.expiry !== stock.expiryDate) c.messages.push(`Expiry Date: batch ${stock.batchNumber} has expiry ${seen.expiry} in row ${seen.rowNo}`);
      if (!seen) fileBatch.set(fb, { expiry: stock.expiryDate, rowNo: row.rowNo });
    }

    // ---- supplier
    let supplierKey: string | null = null;
    if (supplierName && hasStock) {
      supplierKey = norm(supplierName);
      const s = suppliers.byName.get(supplierKey);
      if (s && !s.isActive) c.messages.push(`Supplier: '${s.name}' is archived and cannot receive new stock`);
      if (!s) {
        if (!options.createMissingSuppliers) c.messages.push(`Supplier: '${supplierName}' not found — add it first, or tick "create missing suppliers"`);
        else if (!newSuppliers.some((n) => norm(n) === supplierKey)) newSuppliers.push(supplierName);
      }
    }

    // ---- purchase group (Supplier + Invoice Number)
    let groupKey: string | null = null;
    if (mode === "PURCHASE" && supplierKey && invoiceNo) {
      groupKey = `${supplierKey}|${norm(invoiceNo)}`;
      groupOf.set(row.rowNo, groupKey);
      const g = groups.get(groupKey);
      if (!g) {
        groups.set(groupKey, {
          key: groupKey, supplierKey, supplierName: supplierName!, invoiceNo, purchaseDate: purchaseDate ?? todayYmd(),
          dueDate: null, paidAmount: 0, paymentMethod: null, paymentReference: null, rowNos: [row.rowNo],
        });
      } else {
        g.rowNos.push(row.rowNo);
        if (purchaseDate && purchaseDate !== g.purchaseDate) c.messages.push(`Purchase Date: invoice ${invoiceNo} has date ${g.purchaseDate} in row ${g.rowNos[0]}`);
      }
    }

    // ---- empty-field filling for an existing medicine (option)
    let fillEmpty: Partial<MedMaster> | null = null;
    if (existing && options.updateEmptyFields) {
      const f: Partial<MedMaster> = {};
      for (const k of ["genericName", "manufacturer", "category", "strength", "dosageForm"] as const) {
        if (master[k] && !existing[k]) f[k] = master[k];
      }
      if (master.barcode && !existing.barcode && !byBarcode.has(norm(master.barcode))) f.barcode = master.barcode;
      if (Object.keys(f).length) fillEmpty = f;
    }

    // ---- status and action
    let status: RowStatus = c.messages.length ? "ERROR" : "OK";
    let action = "";
    if (status === "OK") {
      const medLabel = existing ? `existing ${existing.name} (${existing.sku})` : `new medicine ${name}`;
      if (mode === "MASTER") {
        if (existing && !fillEmpty) {
          status = "DUPLICATE";
          action = `Already exists: ${existing.name} (${existing.sku}) — nothing to change`;
        } else if (!existing && masterOnlySeen.has(medKey)) {
          status = "DUPLICATE";
          action = "Same medicine as an earlier row — nothing more to add";
        } else {
          action = existing ? `Fill empty fields of ${medLabel}: ${Object.keys(fillEmpty!).join(", ")}` : `Create ${medLabel}`;
        }
        masterOnlySeen.add(medKey);
      } else {
        const units = stock!.quantity + stock!.freeQuantity;
        action =
          mode === "OPENING"
            ? `${firstMaster.get(medKey)?.rowNo === row.rowNo && !existing ? "Create " : ""}${medLabel}: opening stock +${units} (batch ${stock!.batchNumber}; no amount owed)`
            : `${firstMaster.get(medKey)?.rowNo === row.rowNo && !existing ? "Create " : ""}${medLabel}: purchase ${invoiceNo} from ${supplierName}, stock +${units}`;
        if (fillEmpty) action += `; fill empty fields: ${Object.keys(fillEmpty).join(", ")}`;
      }
    }
    out.push({ rowNo: row.rowNo, status, action, messages: c.messages, warnings: c.warnings, values: row.values });
    if (name && (status !== "ERROR")) {
      plans.push({ rowNo: row.rowNo, medKey, master, stock, mode, supplierKey, groupKey, purchaseDate: purchaseDate ?? todayYmd(), fillEmpty });
    } else if (status === "ERROR" && groupKey) {
      // keep group bookkeeping for the whole-invoice rule below
    }
  }

  // Purchases: an invoice already recorded for that supplier is an error (no double import).
  const supplierIdsInvolved = [...groups.values()].map((g) => suppliers.byName.get(g.supplierKey)?.id).filter((x): x is number => !!x);
  const invoices = await existingInvoices(tx, supplierIdsInvolved);
  for (const g of groups.values()) {
    const sid = suppliers.byName.get(g.supplierKey)?.id;
    if (sid && invoices.has(`${sid}|${norm(g.invoiceNo)}`)) {
      for (const r of out) if (g.rowNos.includes(r.rowNo)) {
        r.status = "ERROR";
        r.messages.push(`Invoice ${g.invoiceNo} already exists for ${suppliers.byName.get(g.supplierKey)!.name}`);
      }
    }
  }
  const badGroups = failWholeGroups(out, groupOf, (g) => `invoice ${groups.get(g)?.invoiceNo}`);
  const okRows = new Set(out.filter((r) => r.status !== "ERROR").map((r) => r.rowNo));
  const finalPlans = plans.filter((p) => okRows.has(p.rowNo));
  const finalGroups = [...groups.values()].filter((g) => !badGroups.has(g.key));
  const usedSuppliers = new Set(finalPlans.map((p) => p.supplierKey).filter(Boolean) as string[]);
  const finalNewSuppliers = newSuppliers.filter((n) => usedSuppliers.has(norm(n)));

  const okPlans = finalPlans.filter((p) => out.find((r) => r.rowNo === p.rowNo)!.status === "OK");
  const newMeds = new Set(okPlans.filter((p) => p.medKey.startsWith("N:")).map((p) => p.medKey));
  const stockUnits = okPlans.reduce((n, p) => n + (p.stock ? p.stock.quantity + p.stock.freeQuantity : 0), 0);
  let purchaseTotal = 0;
  for (const g of finalGroups) {
    const lines = okPlans.filter((p) => p.groupKey === g.key).map((p) => ({ ...p.stock!, medicineId: 1, sellingRate: p.stock!.sellingRate }));
    if (lines.length) purchaseTotal += computePurchaseTotals(lines as never).totalAmount;
  }
  return {
    rows: out,
    summary: summarize(out, {
      willCreate: { medicines: newMeds.size, suppliers: finalNewSuppliers.length, purchases: finalGroups.length, openingStockRows: okPlans.filter((p) => p.mode === "OPENING").length },
      willUpdate: { medicinesFilled: okPlans.filter((p) => p.fillEmpty).length },
      stockUnits,
      purchaseTotal: Math.round(purchaseTotal * 100) / 100,
    }),
    plan: { dataset: "MEDICINES", rows: okPlans, newSuppliers: finalNewSuppliers, groups: finalGroups },
  };
}

// ------------------------------------------------------------------ SUPPLIERS
async function analyzeSuppliers(tx: Tx, input: MappedRow[]): Promise<Analysis> {
  const existing = await tx.supplier.findMany({ select: { name: true, pan: true } });
  const names = new Set(existing.map((s) => norm(s.name)));
  const pans = new Set(existing.filter((s) => s.pan).map((s) => norm(s.pan)));
  const fileNames = new Map<string, number>();
  const filePans = new Map<string, number>();
  const out: PreviewRow[] = [];
  const plans: SupplierRowPlan[] = [];
  for (const row of input) {
    const c = new RowCtx(row, "SUPPLIERS");
    const name = c.take("name", text(c.get("name"), 200));
    if (!name && !c.messages.length) c.messages.push("Supplier Name: is required");
    const data = {
      name: name ?? "",
      contactPerson: c.take("contactPerson", text(c.get("contactPerson"), 200)) ?? null,
      phone: c.take("phone", text(c.get("phone"), 50)) ?? null,
      email: c.take("email", text(c.get("email"), 200)) ?? null,
      address: c.take("address", text(c.get("address"), 500)) ?? null,
      pan: c.take("pan", text(c.get("pan"), 50)) ?? null,
      vatNo: c.take("vatNo", text(c.get("vatNo"), 50)) ?? null,
      regNo: c.take("regNo", text(c.get("regNo"), 50)) ?? null,
      paymentTerms: c.take("paymentTerms", text(c.get("paymentTerms"), 200)) ?? null,
      openingBalance: c.take("openingBalance", money(c.get("openingBalance"), { allowBlank: true, blankAs: 0 })) ?? 0,
      notes: c.take("notes", text(c.get("notes"), 1000)) ?? null,
      isActive: c.take("active", yesNo(c.get("active"), true)) ?? true,
    };
    let status: RowStatus = c.messages.length ? "ERROR" : "OK";
    let action = "";
    if (status === "OK") {
      const dupDb = names.has(norm(name)) ? `a supplier named '${name}' already exists` : data.pan && pans.has(norm(data.pan)) ? `a supplier with PAN ${data.pan} already exists` : null;
      const dupFile = fileNames.has(norm(name)) ? `same name as row ${fileNames.get(norm(name))}` : data.pan && filePans.has(norm(data.pan)) ? `same PAN as row ${filePans.get(norm(data.pan))}` : null;
      if (dupDb || dupFile) {
        status = "DUPLICATE";
        action = `Skipped: ${dupDb ?? dupFile}`;
      } else {
        action = `Create supplier ${name}${data.openingBalance > 0 ? ` (opening balance Rs. ${data.openingBalance.toFixed(2)} owed)` : ""}${data.isActive ? "" : " — archived"}`;
        plans.push({ rowNo: row.rowNo, data });
      }
      fileNames.set(norm(name), fileNames.get(norm(name)) ?? row.rowNo);
      if (data.pan) filePans.set(norm(data.pan), filePans.get(norm(data.pan)) ?? row.rowNo);
    }
    out.push({ rowNo: row.rowNo, status, action, messages: c.messages, warnings: c.warnings, values: row.values });
  }
  return { rows: out, summary: summarize(out, { willCreate: { suppliers: plans.length } }), plan: { dataset: "SUPPLIERS", rows: plans } };
}

// ------------------------------------------------------------------ CUSTOMERS
const phoneKey = (p: string | null) => (p ?? "").replace(/[^\d+]/g, "");
async function analyzeCustomers(tx: Tx, input: MappedRow[]): Promise<Analysis> {
  const existing = await tx.customer.findMany({ select: { name: true, phone: true } });
  const keys = new Set(existing.map((x) => `${norm(x.name)}|${phoneKey(x.phone)}`));
  const fileKeys = new Map<string, number>();
  const out: PreviewRow[] = [];
  const plans: CustomerRowPlan[] = [];
  for (const row of input) {
    const c = new RowCtx(row, "CUSTOMERS");
    const name = c.take("name", text(c.get("name"), 200));
    if (!name && !c.messages.length) c.messages.push("Customer Name: is required");
    const data = {
      name: name ?? "",
      phone: c.take("phone", text(c.get("phone"), 50)) ?? null,
      email: c.take("email", text(c.get("email"), 200)) ?? null,
      address: c.take("address", text(c.get("address"), 500)) ?? null,
      panVat: c.take("panVat", text(c.get("panVat"), 50)) ?? null,
      openingBalance: c.take("openingBalance", money(c.get("openingBalance"), { allowBlank: true, blankAs: 0 })) ?? 0,
      isActive: c.take("active", yesNo(c.get("active"), true)) ?? true,
    };
    let status: RowStatus = c.messages.length ? "ERROR" : "OK";
    let action = "";
    if (status === "OK") {
      const k = `${norm(name)}|${phoneKey(data.phone)}`;
      if (keys.has(k) || fileKeys.has(k)) {
        status = "DUPLICATE";
        action = keys.has(k) ? `Skipped: customer '${name}'${data.phone ? ` (${data.phone})` : ""} already exists` : `Skipped: same name and phone as row ${fileKeys.get(k)}`;
      } else {
        action = `Create customer ${name}${data.openingBalance > 0 ? ` (owes Rs. ${data.openingBalance.toFixed(2)})` : ""}`;
        plans.push({ rowNo: row.rowNo, data });
      }
      if (!fileKeys.has(k)) fileKeys.set(k, row.rowNo);
    }
    out.push({ rowNo: row.rowNo, status, action, messages: c.messages, warnings: c.warnings, values: row.values });
  }
  return { rows: out, summary: summarize(out, { willCreate: { customers: plans.length } }), plan: { dataset: "CUSTOMERS", rows: plans } };
}

// ------------------------------------------------------------------ PURCHASES (lines)
const METHODS = ["CASH", "BANK", "CHEQUE", "WALLET", "CARD"];
async function analyzePurchases(tx: Tx, input: MappedRow[], options: ImportOptions): Promise<Analysis> {
  const meds = await tx.medicine.findMany({ select: { id: true, name: true, sku: true, isActive: true } });
  const bySku = new Map(meds.map((m) => [norm(m.sku), m]));
  const byName = new Map<string, (typeof meds)[number][]>();
  for (const m of meds) byName.set(norm(m.name), [...(byName.get(norm(m.name)) ?? []), m]);
  const batches = await tx.medicineBatch.findMany({ select: { medicineId: true, batchNumber: true, expiryDate: true } });
  const batchExpiry = new Map(batches.map((b) => [`${b.medicineId}|${norm(b.batchNumber)}`, ymdOf(b.expiryDate)]));
  const suppliers = await loadSuppliers(tx);
  const out: PreviewRow[] = [];
  const lines: PurchaseLinePlan[] = [];
  const groups = new Map<string, PurchaseGroup>();
  const groupOf = new Map<number, string>();
  const newSuppliers: string[] = [];
  const fileBatch = new Map<string, { expiry: string; rowNo: number }>();

  for (const row of input) {
    const c = new RowCtx(row, "PURCHASES");
    c.unstored();
    const supplierName = c.take("supplier", text(c.get("supplier"), 200));
    const invoiceNo = c.take("invoiceNo", text(c.get("invoiceNo"), 100));
    if (supplierName === null) c.messages.push("Supplier: is required");
    if (invoiceNo === null) c.messages.push("Invoice Number: is required");
    // Medicine: SKU first, then an unambiguous name.
    const sku = c.take("sku", text(c.get("sku"), 100));
    const medName = c.take("medicineName", text(c.get("medicineName"), 200));
    let med: (typeof meds)[number] | undefined;
    if (sku) {
      med = bySku.get(norm(sku));
      if (!med) c.messages.push(`SKU: '${sku}' not found — add the medicine first (Medicines & Stock template or Medicines page)`);
      else if (medName && norm(medName) !== norm(med.name)) c.messages.push(`SKU '${sku}' belongs to '${med.name}', not '${medName}'`);
    } else if (medName) {
      const found = (byName.get(norm(medName)) ?? []).filter((m) => m.isActive);
      if (found.length === 1) med = found[0];
      else if (found.length === 0) c.messages.push(`Medicine Name: '${medName}' not found — add it first (Medicines & Stock template or Medicines page)`);
      else c.messages.push(`Medicine Name: '${medName}' matches ${found.length} medicines — add the SKU column`);
    } else if (sku === null && medName === null) {
      c.messages.push("Medicine Name or SKU: is required");
    }
    const stock = parseStock(c, { purchase: true });
    const purchaseDate = purchaseDateOf(c, isBlank(c.get("purchaseDate")) && !isBlank(c.get("invoiceDate")) ? "invoiceDate" : "purchaseDate");
    const dueDate = c.take("dueDate", dateValue(c.get("dueDate"), { allowBlank: true })) ?? null;
    const paid = c.take("paidAmount", money(c.get("paidAmount"), { allowBlank: true, blankAs: 0 })) ?? 0;
    const methodRaw = (c.get("paymentMethod") ?? "").trim().toUpperCase();
    if (methodRaw && !METHODS.includes(methodRaw)) c.messages.push(`Payment Method: '${c.get("paymentMethod")}' must be CASH, BANK, CHEQUE, WALLET or CARD`);
    const reference = c.take("paymentReference", text(c.get("paymentReference"), 100)) ?? null;

    if (med && stock) {
      const exp = batchExpiry.get(`${med.id}|${norm(stock.batchNumber)}`);
      if (exp && exp !== stock.expiryDate) c.messages.push(`Expiry Date: batch ${stock.batchNumber} already exists with expiry ${exp}, not ${stock.expiryDate}`);
      const fb = `${med.id}|${norm(stock.batchNumber)}`;
      const seen = fileBatch.get(fb);
      if (seen && seen.expiry !== stock.expiryDate) c.messages.push(`Expiry Date: batch ${stock.batchNumber} has expiry ${seen.expiry} in row ${seen.rowNo}`);
      if (!seen) fileBatch.set(fb, { expiry: stock.expiryDate, rowNo: row.rowNo });
    }
    let groupKey: string | null = null;
    if (supplierName && invoiceNo) {
      const sk = norm(supplierName);
      const s = suppliers.byName.get(sk);
      if (s && !s.isActive) c.messages.push(`Supplier: '${s.name}' is archived and cannot receive new purchases`);
      if (!s) {
        if (!options.createMissingSuppliers) c.messages.push(`Supplier: '${supplierName}' not found — add it first, or tick "create missing suppliers"`);
        else if (!newSuppliers.some((n) => norm(n) === sk)) newSuppliers.push(supplierName);
      }
      groupKey = `${sk}|${norm(invoiceNo)}`;
      groupOf.set(row.rowNo, groupKey);
      const g = groups.get(groupKey);
      if (!g) {
        if (paid > 0 && !methodRaw) c.messages.push("Payment Method: is required when Paid Amount is more than 0");
        groups.set(groupKey, {
          key: groupKey, supplierKey: sk, supplierName, invoiceNo, purchaseDate: purchaseDate ?? todayYmd(), dueDate,
          paidAmount: paid, paymentMethod: methodRaw || null, paymentReference: reference, rowNos: [row.rowNo],
        });
      } else {
        g.rowNos.push(row.rowNo);
        if (purchaseDate && purchaseDate !== g.purchaseDate) c.messages.push(`Purchase Date: invoice ${invoiceNo} has date ${g.purchaseDate} in row ${g.rowNos[0]}`);
        if (paid > 0 || methodRaw || reference) c.messages.push(`Paid Amount / Payment Method / Reference: only on the first row of invoice ${invoiceNo} (row ${g.rowNos[0]})`);
        if (dueDate && dueDate !== g.dueDate) c.messages.push(`Due Date: invoice ${invoiceNo} has due date ${g.dueDate ?? "(blank)"} in row ${g.rowNos[0]}`);
      }
    }
    const status: RowStatus = c.messages.length ? "ERROR" : "OK";
    out.push({
      rowNo: row.rowNo, status, messages: c.messages, warnings: c.warnings, values: row.values,
      action: status === "OK" ? `${med!.name} (${med!.sku}) batch ${stock!.batchNumber}: +${stock!.quantity + stock!.freeQuantity} on invoice ${invoiceNo} from ${supplierName}` : "",
    });
    if (status === "OK" && med && stock && groupKey) lines.push({ rowNo: row.rowNo, medicineId: med.id, stock, groupKey });
  }

  // Existing invoices, paid ≤ total, then the whole-invoice rule.
  const invoices = await existingInvoices(tx, [...groups.values()].map((g) => suppliers.byName.get(g.supplierKey)?.id).filter((x): x is number => !!x));
  for (const g of groups.values()) {
    const sid = suppliers.byName.get(g.supplierKey)?.id;
    const err = (m: string) => { for (const r of out) if (g.rowNos.includes(r.rowNo)) { r.status = "ERROR"; r.messages.push(m); } };
    if (sid && invoices.has(`${sid}|${norm(g.invoiceNo)}`)) err(`Invoice ${g.invoiceNo} already exists for ${suppliers.byName.get(g.supplierKey)!.name}`);
    const gl = lines.filter((l) => l.groupKey === g.key);
    if (gl.length === g.rowNos.length) {
      const total = computePurchaseTotals(gl.map((l) => ({ ...l.stock, medicineId: l.medicineId })) as never).totalAmount;
      if (toPaisa(g.paidAmount) > toPaisa(total)) err(`Paid Amount ${g.paidAmount.toFixed(2)} is more than the invoice total ${total.toFixed(2)}`);
    }
  }
  const badGroups = failWholeGroups(out, groupOf, (g) => `invoice ${groups.get(g)?.invoiceNo}`);
  const okLines = lines.filter((l) => !badGroups.has(l.groupKey) && out.find((r) => r.rowNo === l.rowNo)!.status === "OK");
  const finalGroups = [...groups.values()].filter((g) => !badGroups.has(g.key) && okLines.some((l) => l.groupKey === g.key));
  const used = new Set(finalGroups.map((g) => g.supplierKey));
  const finalNewSuppliers = newSuppliers.filter((n) => used.has(norm(n)));
  let purchaseTotal = 0;
  for (const g of finalGroups) {
    purchaseTotal += computePurchaseTotals(okLines.filter((l) => l.groupKey === g.key).map((l) => ({ ...l.stock, medicineId: l.medicineId })) as never).totalAmount;
  }
  return {
    rows: out,
    summary: summarize(out, {
      willCreate: { purchases: finalGroups.length, suppliers: finalNewSuppliers.length },
      stockUnits: okLines.reduce((n, l) => n + l.stock.quantity + l.stock.freeQuantity, 0),
      purchaseTotal: Math.round(purchaseTotal * 100) / 100,
    }),
    plan: { dataset: "PURCHASES", lines: okLines, groups: finalGroups, newSuppliers: finalNewSuppliers },
  };
}

export async function analyze(tx: Tx, dataset: ImportDataset, rows: MappedRow[], options: ImportOptions): Promise<Analysis> {
  if (dataset === "MEDICINES") return analyzeMedicines(tx, rows, options);
  if (dataset === "SUPPLIERS") return analyzeSuppliers(tx, rows);
  if (dataset === "CUSTOMERS") return analyzeCustomers(tx, rows);
  return analyzePurchases(tx, rows, options);
}

// ------------------------------------------------------------------ COMMIT
export type CommitResult = {
  medicinesCreated: number[];
  medicinesUpdated: number[];
  batchesTouched: number[];
  stockTransactions: number[];
  purchases: number[];
  suppliersCreated: number[];
  customersCreated: number[];
};

async function createSupplierRecord(tx: Tx, pharmacyId: number, d: SupplierRowPlan["data"]) {
  const s = await tx.supplier.create({
    data: {
      pharmacyId, name: d.name, contactPerson: d.contactPerson, phone: d.phone, email: d.email, address: d.address,
      pan: d.pan, vatNo: d.vatNo, regNo: d.regNo, paymentTerms: d.paymentTerms, openingBalance: d.openingBalance, notes: d.notes, isActive: d.isActive,
    },
  });
  // Same as the Suppliers page: the opening balance enters the ledger.
  await lockSupplier(tx, s.id);
  await rebalanceSupplier(tx, s.id);
  return s.id;
}

async function nextSku(tx: Tx, pharmacyId: number) {
  for (;;) {
    const sku = formatSku(await nextDocNumber(tx, pharmacyId, "MED"));
    if (!(await tx.medicine.findFirst({ where: { pharmacyId, sku } }))) return sku;
  }
}

async function runPurchase(
  tx: Tx,
  ctx: { userId: number; pharmacyId: number; jobId: number },
  g: PurchaseGroup,
  supplierId: number,
  items: { medicineId: number; stock: StockLine }[],
  n: number
) {
  const total = computePurchaseTotals(items.map((i) => ({ ...i.stock, medicineId: i.medicineId })) as never).totalAmount;
  const paid = g.paidAmount;
  const input = parseOrThrow(purchaseCreateInput, {
    supplierId,
    invoiceNo: g.invoiceNo,
    purchaseDate: g.purchaseDate,
    paymentType: toPaisa(paid) === toPaisa(total) && paid > 0 ? "CASH" : "CREDIT",
    paidAmount: paid,
    paymentMethod: paid > 0 ? g.paymentMethod : null,
    paymentReference: g.paymentReference,
    paidDate: g.purchaseDate,
    creditDueDate: g.dueDate,
    notes: `Imported (import #${ctx.jobId})`,
    items: items.map((i) => ({
      medicineId: i.medicineId, batchNumber: i.stock.batchNumber, quantity: i.stock.quantity, freeQuantity: i.stock.freeQuantity,
      purchaseRate: i.stock.purchaseRate, sellingRate: i.stock.sellingRate, mrp: i.stock.mrp, discount: i.stock.discount, vat: i.stock.vat, expiryDate: i.stock.expiryDate,
    })),
    idempotencyKey: `import-${ctx.jobId}-${n}`,
  });
  const checked = checkPurchaseInput(input);
  return createPurchaseInTx(tx, ctx.userId, ctx.pharmacyId, input, checked);
}

export async function commitPlan(tx: Tx, ctx: { userId: number; pharmacyId: number; jobId: number; fileName: string }, plan: Plan): Promise<CommitResult> {
  const r: CommitResult = { medicinesCreated: [], medicinesUpdated: [], batchesTouched: [], stockTransactions: [], purchases: [], suppliersCreated: [], customersCreated: [] };
  const supplierIds = new Map<string, number>();
  const resolveSupplier = async (key: string) => {
    if (supplierIds.has(key)) return supplierIds.get(key)!;
    const s = (await tx.supplier.findMany({ select: { id: true, name: true } })).find((x) => norm(x.name) === key);
    if (!s) throw httpError(409, `Supplier '${key}' not found`);
    supplierIds.set(key, s.id);
    return s.id;
  };
  const createMissing = async (names: string[]) => {
    for (const name of names) {
      const id = await createSupplierRecord(tx, ctx.pharmacyId, {
        name, contactPerson: null, phone: null, email: null, address: null, pan: null, vatNo: null, regNo: null, paymentTerms: null, openingBalance: 0, notes: `Created by import #${ctx.jobId}`, isActive: true,
      });
      supplierIds.set(norm(name), id);
      r.suppliersCreated.push(id);
    }
  };

  if (plan.dataset === "SUPPLIERS") {
    for (const p of plan.rows) r.suppliersCreated.push(await createSupplierRecord(tx, ctx.pharmacyId, p.data));
    return r;
  }
  if (plan.dataset === "CUSTOMERS") {
    for (const p of plan.rows) {
      const c = await tx.customer.create({ data: { pharmacyId: ctx.pharmacyId, ...p.data, dueAmount: p.data.openingBalance } });
      r.customersCreated.push(c.id);
    }
    return r;
  }
  if (plan.dataset === "PURCHASES") {
    await createMissing(plan.newSuppliers);
    let n = 0;
    for (const g of plan.groups) {
      const items = plan.lines.filter((l) => l.groupKey === g.key).map((l) => ({ medicineId: l.medicineId, stock: l.stock }));
      const res = await runPurchase(tx, ctx, g, await resolveSupplier(g.supplierKey), items, ++n);
      r.purchases.push(res.purchaseId);
    }
    return r;
  }

  // MEDICINES & STOCK — rows in file order.
  await createMissing(plan.newSuppliers);
  const medIds = new Map<string, number>();
  for (const p of plan.rows) {
    if (p.medKey.startsWith("E:")) medIds.set(p.medKey, Number(p.medKey.slice(2)));
  }
  const filled = new Set<string>();
  const doneGroups = new Set<string>();
  let n = 0;
  for (const p of plan.rows) {
    // 1. the medicine
    if (!medIds.has(p.medKey)) {
      const m = p.master;
      const created = await tx.medicine.create({
        data: {
          pharmacyId: ctx.pharmacyId, name: m.name, genericName: m.genericName, manufacturer: m.manufacturer, category: m.category,
          strength: m.strength, dosageForm: m.dosageForm, unit: m.unit ?? "unit", barcode: m.barcode,
          minStock: m.minStock ?? 0, reorderLevel: m.reorderLevel ?? 0, sku: m.sku ?? (await nextSku(tx, ctx.pharmacyId)),
        },
      });
      medIds.set(p.medKey, created.id);
      r.medicinesCreated.push(created.id);
    } else if (p.fillEmpty && !filled.has(p.medKey)) {
      // Only fields that are still empty (checked again here, inside the transaction).
      const id = medIds.get(p.medKey)!;
      const cur = await tx.medicine.findUniqueOrThrow({ where: { id } });
      const data: Record<string, string> = {};
      for (const [k, v] of Object.entries(p.fillEmpty)) if (v != null && (cur as Record<string, unknown>)[k] == null) data[k] = String(v);
      if (Object.keys(data).length) {
        await tx.medicine.update({ where: { id }, data });
        r.medicinesUpdated.push(id);
      }
      filled.add(p.medKey);
    }
    const medicineId = medIds.get(p.medKey)!;
    if (!p.stock) continue;

    // 2a. opening stock: batch + StockTransaction, no purchase, no amount owed
    if (p.mode === "OPENING") {
      const supplierId = p.supplierKey ? await resolveSupplier(p.supplierKey) : null;
      const qty = p.stock.quantity + p.stock.freeQuantity;
      const existing = await tx.medicineBatch.findUnique({ where: { medicineId_batchNumber: { medicineId, batchNumber: p.stock.batchNumber } } });
      if (existing && ymdOf(existing.expiryDate) !== p.stock.expiryDate) throw httpError(409, `Row ${p.rowNo}: batch ${p.stock.batchNumber} expiry changed since the preview`);
      const batch = existing
        ? await tx.medicineBatch.update({ where: { id: existing.id }, data: { quantity: { increment: qty }, ...(p.stock.mrp != null ? { mrp: p.stock.mrp } : {}) } })
        : await tx.medicineBatch.create({
            data: {
              pharmacyId: ctx.pharmacyId, medicineId, batchNumber: p.stock.batchNumber, purchaseRate: p.stock.purchaseRate,
              sellingRate: p.stock.sellingRate, mrp: p.stock.mrp, quantity: qty, expiryDate: new Date(p.stock.expiryDate), supplierId,
            },
          });
      const st = await tx.stockTransaction.create({
        data: {
          pharmacyId: ctx.pharmacyId, medicineId, batchId: batch.id, type: "PURCHASE", quantity: qty, quantityIn: qty, balanceAfter: batch.quantity,
          reference: `Opening stock (imported #${ctx.jobId}, row ${p.rowNo}; no purchase / no amount owed)`, supplierId: supplierId ?? undefined, userId: ctx.userId,
        },
      });
      r.batchesTouched.push(batch.id);
      r.stockTransactions.push(st.id);
      continue;
    }
    // 2b. purchase: the whole invoice at its first row, through the Purchases service
    if (p.mode === "PURCHASE" && p.groupKey && !doneGroups.has(p.groupKey)) {
      doneGroups.add(p.groupKey);
      const g = plan.groups.find((x) => x.key === p.groupKey)!;
      const items: { medicineId: number; stock: StockLine }[] = [];
      for (const q of plan.rows.filter((x) => x.groupKey === p.groupKey)) {
        if (!medIds.has(q.medKey)) {
          // a later row of this invoice introduces a new medicine: create it now
          const m = q.master;
          const created = await tx.medicine.create({
            data: {
              pharmacyId: ctx.pharmacyId, name: m.name, genericName: m.genericName, manufacturer: m.manufacturer, category: m.category,
              strength: m.strength, dosageForm: m.dosageForm, unit: m.unit ?? "unit", barcode: m.barcode,
              minStock: m.minStock ?? 0, reorderLevel: m.reorderLevel ?? 0, sku: m.sku ?? (await nextSku(tx, ctx.pharmacyId)),
            },
          });
          medIds.set(q.medKey, created.id);
          r.medicinesCreated.push(created.id);
        }
        items.push({ medicineId: medIds.get(q.medKey)!, stock: q.stock! });
      }
      const res = await runPurchase(tx, ctx, g, await resolveSupplier(g.supplierKey), items, ++n);
      r.purchases.push(res.purchaseId);
    }
  }
  return r;
}
