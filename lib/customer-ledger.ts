// Customer ledger (receivables statement), DERIVED from the existing records every time:
// opening balance, credit sales, customer payments, sales returns and authorised
// adjustments. Nothing here writes to the database and no second balance is stored.
//
// Convention (customer receivable):
//   Debit  = opening balance, the UNPAID part of a credit sale (total − paid at the
//            counter; fully paid cash sales are never receivables), debit adjustments.
//   Credit = payments received, sales returns (credited part), credit adjustments.
//   Running balance = previous + debit − credit  (positive = customer owes; negative =
//   credit balance in the customer's favour).
//
// Returns: a returned line is valued at its share of the bill AFTER the bill discount,
// plus its VAT share (factor = sale total ÷ subtotal), and never more than was sold
// (earlier over-returns are capped and flagged). A return first reduces what THAT invoice
// still owes; any remainder is refundable to the customer and is shown, but it is not a
// ledger credit (it is money handed back, not a receivable reduction).
// Payments and credit adjustments settle the oldest debts first (FIFO); money beyond
// all open debts is kept as a credit balance and used by later debts.
// All arithmetic is in whole paisa.
import type { Prisma } from "@prisma/client";
import { httpError } from "@/lib/api-error";
import { fromPaisa, toPaisa } from "@/lib/money";

type Tx = Prisma.TransactionClient;

export type CustomerLedgerType = "OPENING" | "CREDIT_SALE" | "RETURN" | "PAYMENT" | "ADJUSTMENT_DEBIT" | "ADJUSTMENT_CREDIT";
export const CUSTOMER_LEDGER_TYPES: CustomerLedgerType[] = ["OPENING", "CREDIT_SALE", "RETURN", "PAYMENT", "ADJUSTMENT_DEBIT", "ADJUSTMENT_CREDIT"];
export const CUSTOMER_LEDGER_TYPE_LABEL: Record<CustomerLedgerType, string> = {
  OPENING: "Opening balance",
  CREDIT_SALE: "Credit sale",
  RETURN: "Sales return",
  PAYMENT: "Payment received",
  ADJUSTMENT_DEBIT: "Adjustment (debit)",
  ADJUSTMENT_CREDIT: "Adjustment (credit)",
};
const RANK: Record<CustomerLedgerType, number> = { OPENING: 0, CREDIT_SALE: 1, ADJUSTMENT_DEBIT: 2, RETURN: 3, PAYMENT: 4, ADJUSTMENT_CREDIT: 5 };

export type CustomerLedgerEntry = {
  date: string;
  type: CustomerLedgerType;
  reference: string;
  description: string;
  debit: number;
  credit: number;
  balance: number;
  link: { kind: "sale" | "payment" | "return" | "adjustment" | "customer"; id: number; saleId?: number };
  invoiceNo?: string | null;
  method?: string | null;
  transactionRef?: string | null;
  notes?: string | null;
  recordedBy?: string | null;
  /** Return only: money owed back to the customer that is NOT a ledger credit. */
  refundable?: number;
  /** Return only: quantities/value ignored because they exceed what was sold. */
  excessIgnored?: boolean;
};

export type CustomerInvoiceRow = {
  saleId: number;
  invoiceNo: string;
  date: string;
  invoiceAmount: number;
  paidAtCounter: number;
  creditAmount: number;
  paidLater: number;
  returned: number;
  outstanding: number;
};

export const formatCustomerPaymentRef = (id: number) => `CPAY-${String(id).padStart(5, "0")}`;
export const formatReturnRef = (id: number) => `RET-${String(id).padStart(5, "0")}`;
export const formatAdjustmentRef = (id: number) => `CADJ-${String(id).padStart(5, "0")}`;

// ---------------------------------------------------------------- Nepal calendar days
// Nepal is UTC+05:45 all year (no daylight saving), so a Nepal day is a fixed UTC window
// whatever the server's own time zone is.
const NPT_MS = (5 * 60 + 45) * 60_000;
const ymdOk = (s?: string | null) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z"));
export function nepalDayStart(ymd: string): Date {
  return new Date(Date.parse(ymd + "T00:00:00Z") - NPT_MS);
}
export function nepalDayEnd(ymd: string): Date {
  return new Date(Date.parse(ymd + "T00:00:00Z") - NPT_MS + 86_400_000 - 1);
}
/** Today's date in Nepal as YYYY-MM-DD. */
export function nepalToday(at: Date = new Date()): string {
  return new Date(at.getTime() + NPT_MS).toISOString().slice(0, 10);
}
export function parseNepalRange(from?: string | null, to?: string | null) {
  if (from && !ymdOk(from)) throw httpError(400, "from must be a date (YYYY-MM-DD)");
  if (to && !ymdOk(to)) throw httpError(400, "to must be a date (YYYY-MM-DD)");
  if (from && to && from > to) throw httpError(400, "The start date must be on or before the end date");
  return { from: from ? nepalDayStart(from) : null, to: to ? nepalDayEnd(to) : null };
}

// ---------------------------------------------------------------- builder
type Raw = {
  at: Date;
  seq: number;
  type: CustomerLedgerType;
  reference: string;
  description: string;
  link: CustomerLedgerEntry["link"];
  invoiceNo?: string | null;
  method?: string | null;
  transactionRef?: string | null;
  notes?: string | null;
  recordedBy?: string | null;
  // amounts in paisa; for RETURN the credit is decided while replaying (FIFO state)
  amountP: number;
  saleId?: number;
  excessIgnored?: boolean;
  /** Returns recorded by this version: the credit to the balance is stored, not derived. */
  settledCreditP?: number;
  settledRefundP?: number;
};

export type CustomerLedgerFilters = {
  from?: Date | null;
  to?: Date | null;
  types?: CustomerLedgerType[] | null;
  q?: string | null;
};

export async function getCustomerLedger(tx: Tx, customerId: number, filters: CustomerLedgerFilters = {}) {
  if (!Number.isInteger(customerId) || customerId <= 0) throw httpError(400, "Invalid customer");
  const customer = await tx.customer.findUnique({ where: { id: customerId } });
  if (!customer) throw httpError(404, "Customer not found");

  const [sales, payments, returns, adjustments] = await Promise.all([
    tx.sale.findMany({
      where: { customerId, cancelled: false },
      select: { id: true, invoiceNo: true, saleDate: true, subtotal: true, total: true, paid: true, paymentMethod: true, items: { select: { id: true, quantity: true, sellingRate: true } }, cashier: { select: { name: true } } },
    }),
    tx.customerPayment.findMany({ where: { customerId }, include: { sale: { select: { invoiceNo: true } } } }),
    tx.return.findMany({
      where: { sale: { customerId, cancelled: false } },
      include: { items: { select: { saleItemId: true, quantity: true } }, sale: { select: { id: true, invoiceNo: true } } },
    }),
    tx.customerAdjustment.findMany({ where: { customerId } }),
  ]);

  // ----- events
  const raw: Raw[] = [];
  const openingP = toPaisa(customer.openingBalance ?? 0);
  if (openingP !== 0) {
    raw.push({ at: customer.createdAt, seq: 0, type: "OPENING", reference: "Opening", description: openingP < 0 ? "Opening balance (advance in customer favour)" : "Opening balance", link: { kind: "customer", id: customer.id }, amountP: openingP });
  }
  const saleById = new Map(sales.map((s) => [s.id, s]));
  for (const s of sales) {
    const totalP = toPaisa(s.total);
    const paidP = Math.min(toPaisa(s.paid), totalP);
    const creditP = totalP - paidP;
    if (creditP <= 0) continue; // fully paid at the counter: never a receivable
    raw.push({
      at: s.saleDate, seq: s.id, type: "CREDIT_SALE", reference: s.invoiceNo,
      description: `Credit sale — bill ${fromPaisa(totalP).toFixed(2)}, paid at counter ${fromPaisa(paidP).toFixed(2)}`,
      link: { kind: "sale", id: s.id, saleId: s.id }, invoiceNo: s.invoiceNo, amountP: creditP, saleId: s.id, recordedBy: s.cashier?.name ?? null,
    });
  }
  // Returns valued at the bill's net rate, capped at what was sold (per line) and at the
  // bill total (per sale) — in the order they happened.
  const returnedQty = new Map<number, number>();
  const returnedValueP = new Map<number, number>();
  for (const r of [...returns].sort((a, b) => a.returnDate.getTime() - b.returnDate.getTime() || a.id - b.id)) {
    const sale = saleById.get(r.saleId);
    if (!sale) continue;
    if (r.settled) {
      // Recorded settlement (credit to the balance + cash refund), validated when saved.
      for (const it of r.items) returnedQty.set(it.saleItemId, (returnedQty.get(it.saleItemId) ?? 0) + it.quantity);
      returnedValueP.set(sale.id, (returnedValueP.get(sale.id) ?? 0) + toPaisa(r.totalAmount));
      raw.push({
        at: r.returnDate, seq: r.id, type: "RETURN", reference: r.returnNo ?? formatReturnRef(r.id),
        description: `Return against ${sale.invoiceNo}${r.reason ? `: ${r.reason}` : ""}`,
        link: { kind: "return", id: r.id, saleId: sale.id }, invoiceNo: sale.invoiceNo, amountP: toPaisa(r.totalAmount), saleId: sale.id,
        settledCreditP: toPaisa(r.creditAmount), settledRefundP: toPaisa(r.refundAmount), method: r.refundAmount > 0 ? r.refundMethod ?? null : null,
      });
      continue;
    }
    const subtotalP = toPaisa(sale.subtotal);
    const totalP = toPaisa(sale.total);
    let valueP = 0;
    let excess = false;
    for (const it of r.items) {
      const line = sale.items.find((x) => x.id === it.saleItemId);
      if (!line) continue;
      const already = returnedQty.get(line.id) ?? 0;
      const allowed = Math.max(0, Math.min(it.quantity, line.quantity - already));
      if (allowed < it.quantity) excess = true;
      returnedQty.set(line.id, already + allowed);
      const grossP = allowed * toPaisa(line.sellingRate);
      valueP += subtotalP > 0 ? Math.round((grossP * totalP) / subtotalP) : 0;
    }
    const soFar = returnedValueP.get(sale.id) ?? 0;
    if (soFar + valueP > totalP) {
      valueP = Math.max(0, totalP - soFar);
      excess = true;
    }
    returnedValueP.set(sale.id, soFar + valueP);
    raw.push({
      at: r.returnDate, seq: r.id, type: "RETURN", reference: formatReturnRef(r.id),
      description: `Return against ${sale.invoiceNo}${r.reason ? `: ${r.reason}` : ""}`,
      link: { kind: "return", id: r.id, saleId: sale.id }, invoiceNo: sale.invoiceNo, amountP: valueP, saleId: sale.id, excessIgnored: excess,
    });
  }
  for (const p of payments) {
    raw.push({
      at: p.paidDate, seq: p.id, type: "PAYMENT", reference: p.paymentNo ?? formatCustomerPaymentRef(p.id), description: "Payment received",
      link: { kind: "payment", id: p.id }, invoiceNo: p.sale?.invoiceNo ?? null, method: p.method ?? null, transactionRef: p.reference ?? null, notes: p.note ?? null,
      amountP: toPaisa(p.amount),
    });
  }
  for (const a of adjustments) {
    raw.push({
      at: a.adjustmentDate, seq: a.id, type: a.type === "DEBIT" ? "ADJUSTMENT_DEBIT" : "ADJUSTMENT_CREDIT", reference: formatAdjustmentRef(a.id),
      description: `Adjustment: ${a.reason}`, link: { kind: "adjustment", id: a.id }, notes: a.reason, recordedBy: a.createdByUsername, amountP: toPaisa(a.amount),
    });
  }
  raw.sort((a, b) => {
    if (a.type === "OPENING" && b.type !== "OPENING") return -1;
    if (b.type === "OPENING" && a.type !== "OPENING") return 1;
    return a.at.getTime() - b.at.getTime() || RANK[a.type] - RANK[b.type] || a.seq - b.seq;
  });

  // ----- replay: FIFO settlement and running balance
  type OpenDebt = { key: string; saleId?: number; remainingP: number };
  const open: OpenDebt[] = [];
  let creditBalanceP = 0; // money received beyond all open debts (used by later debts)
  const inv = new Map<number, { paidLaterP: number; returnedP: number }>();
  const invOf = (id: number) => {
    if (!inv.has(id)) inv.set(id, { paidLaterP: 0, returnedP: 0 });
    return inv.get(id)!;
  };
  // FIFO split of each payment, as replayed (used to review / backfill older payments).
  const fifoByPayment = new Map<number, { saleId: number | null; kind: string; amountP: number }[]>();
  const settleFifo = (amountP: number, kind: "payment" | "adjustment", paymentId?: number) => {
    let left = amountP;
    for (const d of open) {
      if (left <= 0) break;
      const take = Math.min(d.remainingP, left);
      if (take <= 0) continue;
      d.remainingP -= take;
      left -= take;
      if (d.saleId != null && kind === "payment") invOf(d.saleId).paidLaterP += take;
      if (kind === "payment" && paymentId != null) {
        if (!fifoByPayment.has(paymentId)) fifoByPayment.set(paymentId, []);
        fifoByPayment.get(paymentId)!.push({ saleId: d.saleId ?? null, kind: d.key.split(":")[0], amountP: take });
      }
    }
    creditBalanceP += left;
  };
  const addDebt = (key: string, amountP: number, saleId?: number) => {
    let remaining = amountP;
    if (creditBalanceP > 0) {
      const use = Math.min(creditBalanceP, remaining);
      creditBalanceP -= use;
      remaining -= use;
      if (saleId != null) invOf(saleId).paidLaterP += use;
    }
    open.push({ key, saleId, remainingP: remaining });
  };

  const from = filters.from ?? null;
  const to = filters.to ?? null;
  const types = filters.types && filters.types.length ? new Set(filters.types) : null;
  const q = (filters.q ?? "").trim().toLowerCase();
  let runningP = 0;
  let broughtForwardP = 0;
  let periodDebitP = 0;
  let periodCreditP = 0;
  let allDebitP = 0;
  let allCreditP = 0;
  const entries: CustomerLedgerEntry[] = [];
  for (const r of raw) {
    let debitP = 0;
    let creditP = 0;
    let refundableP = 0;
    switch (r.type) {
      case "OPENING":
        if (r.amountP < 0) {
          // An opening balance in the customer's favour (advance) is a credit.
          creditP = -r.amountP;
          creditBalanceP += creditP;
        } else {
          debitP = r.amountP;
          addDebt("OPENING", r.amountP);
        }
        break;
      case "CREDIT_SALE":
      case "ADJUSTMENT_DEBIT":
        debitP = r.amountP;
        addDebt(`${r.type}:${r.seq}`, r.amountP, r.saleId);
        break;
      case "RETURN": {
        // Reduce what this invoice still owes; the rest is a refund, not a credit.
        const debt = open.find((d) => d.saleId === r.saleId);
        const owed = debt ? debt.remainingP : 0;
        creditP = r.settledCreditP !== undefined ? Math.min(r.settledCreditP, owed) : Math.min(r.amountP, owed);
        refundableP = r.amountP - creditP; // recorded or not, what is not credited was refunded
        if (debt) debt.remainingP -= creditP;
        if (r.saleId != null) invOf(r.saleId).returnedP += creditP;
        break;
      }
      case "PAYMENT":
        creditP = r.amountP;
        settleFifo(r.amountP, "payment", r.seq);
        break;
      case "ADJUSTMENT_CREDIT":
        creditP = r.amountP;
        settleFifo(r.amountP, "adjustment");
        break;
    }
    runningP += debitP - creditP;
    allDebitP += debitP;
    allCreditP += creditP;
    const before = r.type === "OPENING" ? !!from : !!from && r.at < from;
    const after = !!to && r.type !== "OPENING" && r.at > to;
    if (before) {
      broughtForwardP = runningP;
      continue;
    }
    if (after) continue;
    periodDebitP += debitP;
    periodCreditP += creditP;
    const entry: CustomerLedgerEntry = {
      date: r.at.toISOString(), type: r.type, reference: r.reference, description: r.description,
      debit: fromPaisa(debitP), credit: fromPaisa(creditP), balance: fromPaisa(runningP), link: r.link,
      invoiceNo: r.invoiceNo ?? null, method: r.method ?? null, transactionRef: r.transactionRef ?? null, notes: r.notes ?? null, recordedBy: r.recordedBy ?? null,
      ...(r.type === "RETURN" ? { refundable: fromPaisa(refundableP), excessIgnored: !!r.excessIgnored } : {}),
    };
    // Type and reference filters only hide rows; balances stay the true running balance.
    if (types && !types.has(r.type)) continue;
    if (q && ![r.reference, r.invoiceNo ?? "", r.description, r.notes ?? ""].some((x) => x.toLowerCase().includes(q))) continue;
    entries.push(entry);
  }
  const closingP = broughtForwardP + periodDebitP - periodCreditP;
  const currentP = allDebitP - allCreditP;

  const invoices: CustomerInvoiceRow[] = sales
    .map((s) => {
      const totalP = toPaisa(s.total);
      const paidP = Math.min(toPaisa(s.paid), totalP);
      const creditAmountP = totalP - paidP;
      const st = inv.get(s.id) ?? { paidLaterP: 0, returnedP: 0 };
      return {
        saleId: s.id, invoiceNo: s.invoiceNo, date: s.saleDate.toISOString(), invoiceAmount: fromPaisa(totalP), paidAtCounter: fromPaisa(paidP),
        creditAmount: fromPaisa(creditAmountP), paidLater: fromPaisa(st.paidLaterP), returned: fromPaisa(st.returnedP),
        outstanding: fromPaisa(Math.max(0, creditAmountP - st.paidLaterP - st.returnedP)),
      };
    })
    .filter((r) => r.creditAmount > 0)
    .sort((a, b) => a.date.localeCompare(b.date) || a.saleId - b.saleId);

  const recordedP = toPaisa(customer.dueAmount ?? 0);
  const invoiceNoById = new Map(sales.map((s) => [s.id, s.invoiceNo]));
  /** What is still owed, oldest first (FIFO order) — used to allocate new payments. */
  const openDebts = open
    .filter((d) => d.remainingP > 0)
    .map((d) => ({ saleId: d.saleId ?? null, invoiceNo: d.saleId != null ? invoiceNoById.get(d.saleId) ?? null : null, kind: d.key.split(":")[0], remaining: fromPaisa(d.remainingP) }));
  return {
    customer: {
      id: customer.id, name: customer.name, phone: customer.phone, email: customer.email, address: customer.address, panVat: customer.panVat,
      isActive: customer.isActive, openingBalance: fromPaisa(openingP),
    },
    from: from?.toISOString() ?? null,
    to: to?.toISOString() ?? null,
    broughtForward: fromPaisa(broughtForwardP),
    entries,
    totals: { debit: fromPaisa(periodDebitP), credit: fromPaisa(periodCreditP) },
    closingBalance: fromPaisa(closingP),
    /** Whole-history balance from the records (what the customer owes today). */
    currentBalance: fromPaisa(currentP),
    /** The balance stored on the customer record by the rest of the app. */
    recordedBalance: fromPaisa(recordedP),
    reconciled: recordedP === currentP,
    invoices,
    openDebts,
    /** Replayed FIFO split per payment id (paisa). */
    fifoByPayment,
  };
}
export type CustomerLedger = Awaited<ReturnType<typeof getCustomerLedger>>;
