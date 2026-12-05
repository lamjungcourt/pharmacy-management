// Stock ledger for one medicine, DERIVED from the existing stock movements
// (StockTransaction: purchases, sales, returns, purchase returns, adjustments, damage,
// expiry). Read-only: nothing here writes to the database.
//   In / Out come from the signed movement quantity (positive = in, negative = out).
//   Running stock = brought forward + in − out, across all batches of the medicine.
// The current stock on the batches is compared with the ledger's closing stock; any
// difference (stock entered outside a recorded movement) is reported, never "fixed".
import type { Prisma } from "@prisma/client";
import { httpError } from "@/lib/api-error";

type Tx = Prisma.TransactionClient;

export const STOCK_TYPE_LABEL: Record<string, string> = {
  PURCHASE: "Purchase / stock in",
  SALE: "Sale",
  RETURN: "Sales return",
  PURCHASE_RETURN: "Purchase return",
  ADJUSTMENT: "Adjustment",
  DAMAGED: "Damaged",
  EXPIRED: "Expired",
};

export async function getStockLedger(tx: Tx, medicineId: number, range: { from?: Date | null; to?: Date | null } = {}) {
  if (!Number.isInteger(medicineId) || medicineId <= 0) throw httpError(400, "Invalid medicine");
  const medicine = await tx.medicine.findUnique({
    where: { id: medicineId },
    select: { id: true, name: true, genericName: true, sku: true, strength: true, unit: true, isActive: true, batches: { select: { quantity: true } } },
  });
  if (!medicine) throw httpError(404, "Medicine not found");
  const moves = await tx.stockTransaction.findMany({
    where: { OR: [{ medicineId }, { medicineId: null, batch: { medicineId } }] },
    include: { batch: { select: { batchNumber: true, expiryDate: true } }, supplier: { select: { name: true } }, customer: { select: { name: true } }, user: { select: { name: true } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  const from = range.from ?? null;
  const to = range.to ?? null;
  let running = 0;
  let broughtForward = 0;
  let totalIn = 0;
  let totalOut = 0;
  const entries = [];
  for (const m of moves) {
    const qIn = m.quantity > 0 ? m.quantity : 0;
    const qOut = m.quantity < 0 ? -m.quantity : 0;
    running += m.quantity;
    if (from && m.createdAt < from) {
      broughtForward = running;
      continue;
    }
    if (to && m.createdAt > to) continue;
    totalIn += qIn;
    totalOut += qOut;
    entries.push({
      id: m.id,
      date: m.createdAt.toISOString(),
      type: m.type,
      typeLabel: STOCK_TYPE_LABEL[m.type] ?? m.type,
      reference: m.reference ?? "",
      batchNumber: m.batch.batchNumber,
      party: m.supplier?.name ?? m.customer?.name ?? "",
      user: m.user?.name ?? "",
      quantityIn: qIn,
      quantityOut: qOut,
      balance: running,
    });
  }
  const ledgerStock = moves.reduce((s, m) => s + m.quantity, 0);
  const currentStock = medicine.batches.reduce((s, b) => s + b.quantity, 0);
  const { batches: _b, ...med } = medicine;
  return {
    medicine: med,
    from: from?.toISOString() ?? null,
    to: to?.toISOString() ?? null,
    broughtForward,
    entries,
    totals: { in: totalIn, out: totalOut },
    closingStock: broughtForward + totalIn - totalOut,
    currentStock,
    /** Stock on the batches that no recorded movement explains (e.g. very old data). */
    unrecordedDifference: currentStock - ledgerStock,
  };
}
export type StockLedger = Awaited<ReturnType<typeof getStockLedger>>;
