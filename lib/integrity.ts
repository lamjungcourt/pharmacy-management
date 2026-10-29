// Financial & stock integrity snapshot (read-only). Used to prove that a migration changed
// nothing that matters: run it before, run it after, compare. Plain SQL over columns that
// exist both before and after the tenant migration, so the same code works on both.
import { createHash } from "node:crypto";

export type QueryFn = (sql: string) => Promise<Record<string, unknown>[]>;

export type IntegritySnapshot = {
  rowCounts: Record<string, number>;
  suppliers: { id: number; dueAmount: string; ledgerBalance: string; payable: string; advance: string }[];
  allocations: { id: number; paymentId: number | null; purchaseReturnId: number | null; purchaseId: number | null; amount: string; active: boolean }[];
  purchases: { id: number; status: string; totalAmount: string; paidAmount: string; returnedAmount: string }[];
  batches: { id: number; medicineId: number; quantity: number; lastBalanceAfter: number | null }[];
  medicineStock: { medicineId: number; quantity: number }[];
  customers: { id: number; dueAmount: string }[];
  numbers: Record<string, { count: number; sha256: string }>;
  moneyTotals: Record<string, string>;
};

const TABLES = [
  "User", "Medicine", "MedicineBatch", "Supplier", "Customer", "SupplierPayment", "SupplierPaymentAllocation",
  "CustomerPayment", "Purchase", "PurchaseItem", "PurchaseReturn", "PurchaseReturnItem", "Sale", "SaleItem",
  "Return", "ReturnItem", "StockTransaction",
];

const MONEY: [string, string][] = [
  ["Purchase", "totalAmount"], ["Purchase", "paidAmount"], ["Purchase", "returnedAmount"], ["Purchase", "subtotal"],
  ["PurchaseItem", "amount"], ["SupplierPayment", "amount"], ["SupplierPaymentAllocation", "amount"],
  ["PurchaseReturn", "totalAmount"], ["Supplier", "openingBalance"], ["Supplier", "dueAmount"],
  ["Sale", "total"], ["Sale", "paid"], ["SaleItem", "amount"], ["Return", "totalAmount"],
  ["Customer", "dueAmount"], ["CustomerPayment", "amount"],
];

const m2 = (v: unknown) => Number(v ?? 0).toFixed(2);
const sha = (xs: unknown[]) => createHash("sha256").update(JSON.stringify(xs)).digest("hex");

export async function integritySnapshot(q: QueryFn): Promise<IntegritySnapshot> {
  const rowCounts: Record<string, number> = {};
  for (const t of TABLES) rowCounts[t] = Number((await q(`SELECT COUNT(*)::int AS n FROM "${t}"`))[0].n);

  const suppliers = (
    await q(`
      SELECT s."id", s."dueAmount",
        s."openingBalance"
        + COALESCE((SELECT SUM(p."totalAmount") FROM "Purchase" p WHERE p."supplierId" = s."id" AND p."status" <> 'CANCELLED'), 0)
        - COALESCE((SELECT SUM(x."amount") FROM "SupplierPayment" x WHERE x."supplierId" = s."id" AND x."status" = 'ACTIVE'), 0)
        - COALESCE((SELECT SUM(r."totalAmount") FROM "PurchaseReturn" r WHERE r."supplierId" = s."id"), 0) AS bal
      FROM "Supplier" s ORDER BY s."id"`)
  ).map((r) => {
    const bal = Number(r.bal);
    return { id: Number(r.id), dueAmount: m2(r.dueAmount), ledgerBalance: m2(bal), payable: m2(Math.max(bal, 0)), advance: m2(Math.max(-bal, 0)) };
  });

  const allocations = (
    await q(`SELECT "id", "paymentId", "purchaseReturnId", "purchaseId", "amount", ("releasedAt" IS NULL) AS active FROM "SupplierPaymentAllocation" ORDER BY "id"`)
  ).map((r) => ({
    id: Number(r.id),
    paymentId: r.paymentId == null ? null : Number(r.paymentId),
    purchaseReturnId: r.purchaseReturnId == null ? null : Number(r.purchaseReturnId),
    purchaseId: r.purchaseId == null ? null : Number(r.purchaseId),
    amount: m2(r.amount),
    active: Boolean(r.active),
  }));

  const purchases = (await q(`SELECT "id", "status", "totalAmount", "paidAmount", "returnedAmount" FROM "Purchase" ORDER BY "id"`)).map((r) => ({
    id: Number(r.id), status: String(r.status), totalAmount: m2(r.totalAmount), paidAmount: m2(r.paidAmount), returnedAmount: m2(r.returnedAmount),
  }));

  const batches = (
    await q(`
      SELECT b."id", b."medicineId", b."quantity",
        (SELECT t."balanceAfter" FROM "StockTransaction" t WHERE t."batchId" = b."id" ORDER BY t."id" DESC LIMIT 1) AS last
      FROM "MedicineBatch" b ORDER BY b."id"`)
  ).map((r) => ({ id: Number(r.id), medicineId: Number(r.medicineId), quantity: Number(r.quantity), lastBalanceAfter: r.last == null ? null : Number(r.last) }));

  const medicineStock = (await q(`SELECT "medicineId", SUM("quantity")::int AS qty FROM "MedicineBatch" GROUP BY "medicineId" ORDER BY "medicineId"`)).map((r) => ({
    medicineId: Number(r.medicineId), quantity: Number(r.qty),
  }));

  const customers = (await q(`SELECT "id", "dueAmount" FROM "Customer" ORDER BY "id"`)).map((r) => ({ id: Number(r.id), dueAmount: m2(r.dueAmount) }));

  const numbers: IntegritySnapshot["numbers"] = {};
  for (const [label, sql] of [
    ["Sale.invoiceNo", `SELECT "invoiceNo" AS v FROM "Sale" ORDER BY "id"`],
    ["SupplierPayment.paymentNo", `SELECT "paymentNo" AS v FROM "SupplierPayment" ORDER BY "id"`],
    ["PurchaseReturn.returnNo", `SELECT "returnNo" AS v FROM "PurchaseReturn" ORDER BY "id"`],
    ["Purchase.invoiceNo", `SELECT "invoiceNo" AS v FROM "Purchase" ORDER BY "id"`],
    ["Medicine.sku", `SELECT "sku" AS v FROM "Medicine" ORDER BY "id"`],
  ] as const) {
    const vals = (await q(sql)).map((r) => r.v ?? null);
    numbers[label] = { count: vals.length, sha256: sha(vals) };
  }

  const moneyTotals: Record<string, string> = {};
  for (const [t, c] of MONEY) moneyTotals[`${t}.${c}`] = m2((await q(`SELECT ROUND(COALESCE(SUM("${c}"), 0)::numeric, 2) AS s FROM "${t}"`))[0].s);

  return { rowCounts, suppliers, allocations, purchases, batches, medicineStock, customers, numbers, moneyTotals };
}

/** Human-readable list of every difference (empty = identical). */
export function compareSnapshots(before: IntegritySnapshot, after: IntegritySnapshot): string[] {
  const diffs: string[] = [];
  const walk = (path: string, a: unknown, b: unknown) => {
    if (JSON.stringify(a) === JSON.stringify(b)) return;
    if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
      for (const k of new Set([...Object.keys(a as object), ...Object.keys(b as object)])) walk(`${path}.${k}`, (a as any)[k], (b as any)[k]);
      return;
    }
    if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
      a.forEach((x, i) => walk(`${path}[${i}]`, x, b[i]));
      return;
    }
    diffs.push(`${path}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
  };
  walk("snapshot", before, after);
  return diffs;
}

/** Short summary for reports. */
export function summarizeSnapshot(s: IntegritySnapshot) {
  const sum = (xs: string[]) => xs.reduce((t, x) => t + Number(x), 0).toFixed(2);
  return {
    rows: s.rowCounts,
    suppliers: s.suppliers.length,
    totalPayable: sum(s.suppliers.map((x) => x.payable)),
    totalAdvance: sum(s.suppliers.map((x) => x.advance)),
    supplierCacheMismatches: s.suppliers.filter((x) => x.dueAmount !== x.ledgerBalance).length,
    activeAllocations: s.allocations.filter((a) => a.active).length,
    totalStockUnits: s.medicineStock.reduce((t, m) => t + m.quantity, 0),
    batchesWithBalanceMismatch: s.batches.filter((b) => b.lastBalanceAfter != null && b.lastBalanceAfter !== b.quantity).length,
    numbers: s.numbers,
  };
}
