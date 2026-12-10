// RC3.2 — Purchase invoice amendment service.
//
// An amendment is ADDITIVE: the stock effect of the existing lines is never reversed wholesale.
//   * a new medicine line  -> its batch is created, or its quantity added to the existing batch;
//   * an edited line       -> only the DIFFERENCE moves (nothing at all when stock identity and
//                             quantity are unchanged); a line moved to another batch is reversed
//                             on the old batch and applied to the new one;
//   * a removed line       -> only that line's stock is taken back (never below zero);
//   * every other line     -> untouched, same PurchaseItem id, same StockTransaction history.
//
// Transaction + locking design (one interactive transaction, all-or-nothing):
//   1. supplier row  FOR UPDATE   (lockSupplier — same first lock as payments, returns, void, PUT)
//   2. purchase row  FOR UPDATE
//   3. VAT lock row  FOR SHARE    (assertPurchaseDateOpen — re-checked INSIDE the transaction)
//   4. every touched batch FOR UPDATE, in ascending id order (no lock-order deadlocks between
//      two amendments); batches that do not exist yet are created and protected by the
//      (medicine, batch number) unique index.
//   Then: replay check -> revision check -> plan recomputed from the locked state -> impact token
//   check -> acknowledgements / cash confirmation -> writes. Deadlock / serialization / unique
//   races roll back and the whole attempt is retried (max 3); the caller never sees a half state.
//
// Concurrency tokens (no migration): `revision` = SHA-256 over the canonical financial + stock
// state of the purchase (header, lines, their batches, active allocations, return count and the
// supplier's due). `impactToken` = HMAC over (pharmacy, user, revision, the normalised request and
// the computed plan). Execution needs both and recomputes both under the locks.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { audit, type AuditActor } from "./audit";
import { fromPaisa, toPaisa } from "./money";
import { computePurchaseTotals, type InvoiceTerms } from "./purchase-service";
import { allocationTotals, balancePaisa, loadSupplierState, lockSupplier, purchaseRef, rebalanceSupplier } from "./supplier-ledger";
import { assertPurchaseDateOpen, getVatLock, isInLockedPeriod, nepalDateString } from "./period-lock";
import { dayKey, decideExistingLineBatchUpdate, decideNewLineBatch, sameNumber, type BatchValues, type Decision, type SharedField, type SharedValues } from "./purchase-batch-rules";
import type { AmendAck, PurchaseAmendRequest } from "./validation/purchase-amend";
import type { PurchaseLineInput } from "./validation/purchase";

type Tx = Prisma.TransactionClient;
export type AmendCtx = {
  pharmacyId: number;
  actor: NonNullable<AuditActor>;
  req: Request | null;
  /** The route already verified the admin's password (supplier-less cash purchases). */
  reauthenticated: boolean;
};

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const rs = (p: number) => fromPaisa(p);

// ------------------------------------------------------------------------------------------
// canonical JSON, revision, impact token
// ------------------------------------------------------------------------------------------
export function canonical(v: unknown): string {
  if (v === undefined) return "null";
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (v instanceof Date) return JSON.stringify(v.toISOString());
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o)
    .filter((k) => o[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`)
    .join(",")}}`;
}

function tokenKey(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV === "production") throw new Error("SESSION_SECRET must be set in production");
    return "dev-only-insecure-secret-change-me:purchase-amend";
  }
  return `${secret}:purchase-amend`;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ------------------------------------------------------------------------------------------
// state
// ------------------------------------------------------------------------------------------
async function loadState(tx: Tx, purchaseId: number) {
  const purchase = await tx.purchase.findUnique({
    where: { id: purchaseId },
    include: {
      items: {
        orderBy: { id: "asc" },
        include: { batch: true, medicine: { select: { id: true, name: true, strength: true, isActive: true } } },
      },
    },
  });
  if (!purchase) throw httpError(404, "Purchase not found");
  const [returnCount, allocations, supplier] = await Promise.all([
    tx.purchaseReturn.count({ where: { purchaseId } }),
    tx.supplierPaymentAllocation.findMany({
      where: { purchaseId, releasedAt: null },
      include: { payment: { select: { id: true, source: true, purchaseId: true } } },
      orderBy: { id: "asc" },
    }),
    purchase.supplierId ? tx.supplier.findUnique({ where: { id: purchase.supplierId }, select: { id: true, name: true, dueAmount: true } }) : Promise.resolve(null),
  ]);
  return { purchase, items: purchase.items, returnCount, allocations, supplier };
}
type State = Awaited<ReturnType<typeof loadState>>;
type ItemRow = State["items"][number];

const isUpfrontOf = (a: State["allocations"][number], purchaseId: number) => !!a.payment && a.payment.source === "PURCHASE_UPFRONT" && a.payment.purchaseId === purchaseId;

export type Blocker = { code: string; message: string };

function findBlockers(state: State): Blocker[] {
  const out: Blocker[] = [];
  const p = state.purchase;
  if (p.status === "CANCELLED") out.push({ code: "PURCHASE_VOIDED", message: "This purchase was voided and cannot be amended." });
  if (state.returnCount > 0) out.push({ code: "PURCHASE_HAS_RETURNS", message: "This purchase has purchase returns, so it cannot be amended." });
  if (state.allocations.some((a) => !isUpfrontOf(a, p.id))) {
    out.push({ code: "FOREIGN_ALLOCATIONS", message: "Supplier payments or advances made after this purchase were applied to it, so it cannot be amended. Void those payments first." });
  }
  if (p.supplierId == null && toPaisa(p.paidAmount) !== toPaisa(p.totalAmount)) {
    out.push({ code: "CASH_PURCHASE_NOT_PAID", message: "This purchase has no supplier but is not fully paid; it cannot be amended." });
  }
  return out;
}

export function computeRevision(state: State): string {
  const p = state.purchase;
  const canon = {
    v: 1,
    id: p.id,
    supplierId: p.supplierId,
    invoiceNo: p.invoiceNo,
    purchaseDate: p.purchaseDate,
    status: p.status,
    paymentType: p.paymentType,
    subtotal: p.subtotal,
    discountAmount: p.discountAmount,
    invoiceDiscount: p.invoiceDiscount,
    discountPercent: p.discountPercent,
    roundOff: p.roundOff,
    roundingAmount: p.roundingAmount,
    vatAmount: p.vatAmount,
    landedCharges: p.landedCharges,
    totalAmount: p.totalAmount,
    paidAmount: p.paidAmount,
    returnedAmount: p.returnedAmount,
    items: state.items.map((i) => ({
      id: i.id,
      medicineId: i.medicineId,
      batchId: i.batchId,
      quantity: i.quantity,
      freeQuantity: i.freeQuantity,
      purchaseRate: i.purchaseRate,
      sellingRate: i.sellingRate,
      discount: i.discount,
      vat: i.vat,
      vatRate: i.vatRate,
      landedUnitCost: i.landedUnitCost,
      amount: i.amount,
      mrp: i.mrp,
      batch: {
        quantity: i.batch.quantity,
        expiryDate: i.batch.expiryDate,
        purchaseRate: i.batch.purchaseRate,
        sellingRate: i.batch.sellingRate,
        mrp: i.batch.mrp,
        landedCost: i.batch.landedCost,
      },
    })),
    allocations: state.allocations.map((a) => ({ id: a.id, paymentId: a.paymentId, amount: a.amount })),
    returns: state.returnCount,
    supplierDue: state.supplier?.dueAmount ?? null,
  };
  return `r1:${createHash("sha256").update(canonical(canon)).digest("hex")}`;
}

// ------------------------------------------------------------------------------------------
// plan
// ------------------------------------------------------------------------------------------
type Changes = Record<string, { from: unknown; to: unknown }>;
type Entry = {
  kind: "existing" | "added";
  item?: ItemRow;
  input: PurchaseLineInput;
  /** the request edited this line AND something really changes */
  edited: boolean;
  changes: Changes;
  identityChanged: boolean;
  medicineName: string;
  decisions: Decision[];
};
type Op = { kind: "INCREASE" | "DECREASE"; ref: string; qty: number; medicineId: number; txType: "PURCHASE" | "ADJUSTMENT"; note: string; line: string };
type Target = { key: string; ref: string; existingId: number | null; batchNumber: string; medicineId: number; values: BatchValues; startQty: number; createFromEntry: number | null };

type Work = {
  entries: Entry[];
  removed: ItemRow[];
  ops: Op[];
  targets: Map<string, Target>;
  entryTarget: Map<number, string>; // entry index -> target ref
  batchUpdates: { batchId: number; field: SharedField; expected: number | null; next: number | null }[];
  expiryUpdates: { batchId: number; expected: Date; next: string }[];
  itemUpdates: { id: number; data: Prisma.PurchaseItemUncheckedUpdateInput }[];
  totals: ReturnType<typeof computePurchaseTotals>;
  supplierId: number | null;
  purchaseRef: string;
};

const medLabel = (m: { name: string; strength?: string | null }) => (m.strength ? `${m.name} ${m.strength}` : m.name);

function headerView(p: { subtotal: number; discountAmount: number; invoiceDiscount: number; discountPercent: number | null; roundOff: boolean; roundingAmount: number; vatAmount: number; landedCharges: number; totalAmount: number; paidAmount: number; returnedAmount: number }) {
  return {
    subtotal: p.subtotal,
    discountAmount: p.discountAmount,
    invoiceDiscount: p.invoiceDiscount,
    discountPercent: p.discountPercent,
    roundOff: p.roundOff,
    roundingAmount: p.roundingAmount,
    vatAmount: p.vatAmount,
    landedCharges: p.landedCharges,
    totalAmount: p.totalAmount,
    paidAmount: p.paidAmount,
    returnedAmount: p.returnedAmount,
    dueAmount: rs(Math.max(0, toPaisa(p.totalAmount) - toPaisa(p.paidAmount) - toPaisa(p.returnedAmount))),
  };
}

function resolveTerms(p: State["purchase"], over: PurchaseAmendRequest["invoice"]): InvoiceTerms {
  const t: InvoiceTerms = { roundOff: p.roundOff, landedCharges: p.landedCharges };
  if (p.discountPercent != null) t.discountPercent = p.discountPercent;
  else if (p.invoiceDiscount > 0) t.discountAmount = p.invoiceDiscount;
  if (over) {
    if (over.discountPercent !== undefined || over.discountAmount !== undefined) {
      delete t.discountPercent;
      delete t.discountAmount;
      if (over.discountPercent != null) t.discountPercent = over.discountPercent;
      if (over.discountAmount != null) t.discountAmount = over.discountAmount;
    }
    if (over.roundOff !== undefined) t.roundOff = over.roundOff;
    if (over.landedCharges !== undefined) t.landedCharges = over.landedCharges;
  }
  return t;
}

const linePart = (i: ItemRow) => ({
  purchaseItemId: i.id,
  medicineId: i.medicineId,
  medicineName: medLabel(i.medicine),
  batchId: i.batchId,
  batchNumber: i.batch.batchNumber,
  expiryDate: ymd(i.batch.expiryDate),
  quantity: i.quantity,
  freeQuantity: i.freeQuantity,
  purchaseRate: i.purchaseRate,
  sellingRate: i.sellingRate,
  mrp: i.mrp,
  vatRate: i.vatRate,
  discount: i.discount,
  vat: i.vat,
  amount: i.amount,
  landedUnitCost: i.landedUnitCost,
});

/** The batch (medicine + batch number) keys an amendment request will touch beyond its own lines' batches. */
export function targetKeys(state: State, req: PurchaseAmendRequest): { medicineId: number; batchNumber: string }[] {
  const keys = new Map<string, { medicineId: number; batchNumber: string }>();
  const add = (medicineId: number, batchNumber: string) => keys.set(`${medicineId}|${batchNumber}`, { medicineId, batchNumber });
  for (const a of req.add) add(a.medicineId, a.batchNumber);
  for (const e of req.edit) {
    const it = state.items.find((i) => i.id === e.purchaseItemId);
    if (it && (e.medicineId !== undefined || e.batchNumber !== undefined)) add(e.medicineId ?? it.medicineId, e.batchNumber ?? it.batch.batchNumber);
  }
  return [...keys.values()];
}

async function buildPlan(tx: Tx, ctx: AmendCtx, state: State, req: PurchaseAmendRequest) {
  const p = state.purchase;
  const lineErr = (code: string, msg: string, status = 409, extra: Record<string, unknown> = {}) => httpError(status, msg, { code, ...extra });
  const byId = new Map(state.items.map((i) => [i.id, i]));
  for (const id of [...req.edit.map((e) => e.purchaseItemId), ...req.remove]) {
    if (!byId.has(id)) throw lineErr("UNKNOWN_LINE", `Line #${id} is not part of this purchase`, 400);
  }
  const removeSet = new Set(req.remove);
  const editById = new Map(req.edit.map((e) => [e.purchaseItemId, e]));
  const terms = resolveTerms(p, req.invoice);
  const usesInvoiceDiscount = p.discountPercent != null || p.invoiceDiscount > 0;

  // ---- medicines referenced by new / moved lines (tenant-scoped lookup)
  const medIds = new Set<number>();
  for (const a of req.add) medIds.add(a.medicineId);
  for (const e of req.edit) if (e.medicineId !== undefined) medIds.add(e.medicineId);
  const meds = medIds.size ? await tx.medicine.findMany({ where: { id: { in: [...medIds] } }, select: { id: true, name: true, strength: true, isActive: true } }) : [];
  const medById = new Map(meds.map((m) => [m.id, m]));
  for (const id of medIds) if (!medById.has(id)) throw lineErr("MEDICINE_NOT_FOUND", "Medicine not found", 400);

  // ---- entries in invoice order: existing lines (by id) then added lines (request order)
  const entries: Entry[] = [];
  for (const item of state.items) {
    if (removeSet.has(item.id)) continue;
    const base: PurchaseLineInput = {
      medicineId: item.medicineId,
      batchNumber: item.batch.batchNumber,
      quantity: item.quantity,
      freeQuantity: item.freeQuantity,
      purchaseRate: item.purchaseRate,
      sellingRate: item.sellingRate,
      discount: usesInvoiceDiscount ? 0 : item.discount,
      vat: item.vat,
      vatPercent: item.vatRate ?? null,
      expiryDate: ymd(item.batch.expiryDate),
      mrp: item.mrp ?? null,
      ccRate: null,
    };
    const e = editById.get(item.id);
    const next: PurchaseLineInput = { ...base };
    if (e) {
      if (e.medicineId !== undefined) next.medicineId = e.medicineId;
      if (e.batchNumber !== undefined) next.batchNumber = e.batchNumber;
      if (e.quantity !== undefined) next.quantity = e.quantity;
      if (e.freeQuantity !== undefined) next.freeQuantity = e.freeQuantity;
      if (e.purchaseRate !== undefined) next.purchaseRate = e.purchaseRate;
      if (e.sellingRate !== undefined) next.sellingRate = e.sellingRate;
      if (e.discount !== undefined) next.discount = e.discount;
      if (e.vat !== undefined) next.vat = e.vat;
      if (e.vatPercent !== undefined) next.vatPercent = e.vatPercent;
      if (e.mrp !== undefined) next.mrp = e.mrp;
      if (e.expiryDate !== undefined) next.expiryDate = e.expiryDate;
    }
    const changes: Changes = {};
    for (const k of ["medicineId", "batchNumber", "quantity", "freeQuantity", "purchaseRate", "sellingRate", "discount", "vat", "vatPercent", "mrp"] as const) {
      const a = base[k] as unknown;
      const b = next[k] as unknown;
      const differ = typeof a === "number" || typeof b === "number" || a === null || b === null ? !sameNumber(a as number | null, b as number | null) : a !== b;
      if (differ) changes[k] = { from: a, to: b };
    }
    if (dayKey(base.expiryDate) !== dayKey(next.expiryDate)) changes.expiryDate = { from: dayKey(base.expiryDate), to: dayKey(next.expiryDate) };
    const identityChanged = next.medicineId !== item.medicineId || next.batchNumber !== item.batch.batchNumber;
    const medicineName = next.medicineId !== item.medicineId ? medLabel(medById.get(next.medicineId)!) : medLabel(item.medicine);
    entries.push({ kind: "existing", item, input: next, edited: Object.keys(changes).length > 0, changes, identityChanged, medicineName, decisions: [] });
  }
  for (const a of req.add) {
    const { ccRate: _ignored, ...rest } = a;
    void _ignored;
    entries.push({ kind: "added", input: { ...rest, ccRate: null } as PurchaseLineInput, edited: false, changes: {}, identityChanged: false, medicineName: medLabel(medById.get(a.medicineId)!), decisions: [] });
  }
  if (!entries.length) throw lineErr("INVOICE_WOULD_BE_EMPTY", "An invoice must keep at least one medicine line", 400);

  // ---- inactive medicines: not for new lines, moved lines or lines that receive more stock
  for (const [i, en] of entries.entries()) {
    const med = en.kind === "added" || en.identityChanged ? medById.get(en.input.medicineId)! : en.item!.medicine;
    const gainsStock = en.kind === "added" || en.identityChanged || en.input.quantity + en.input.freeQuantity > en.item!.quantity + en.item!.freeQuantity;
    if (!med.isActive && gainsStock) throw lineErr("MEDICINE_INACTIVE", `Line ${i + 1}: ${medLabel(med)} is inactive. Reactivate it first.`, 409);
  }

  // ---- totals with the existing arithmetic (paisa, largest-remainder discount shares, VAT per line)
  const totals = computePurchaseTotals(entries.map((e) => e.input), terms);
  const pharmacy = await tx.pharmacy.findUnique({ where: { id: ctx.pharmacyId }, select: { enforceMrpCeiling: true } });
  for (const [i, en] of entries.entries()) {
    if (en.kind === "existing" && !en.edited) continue;
    const c = totals.computed[i];
    if ((pharmacy?.enforceMrpCeiling ?? true) && en.input.mrp != null && toPaisa(c.sellingRate) > toPaisa(en.input.mrp)) {
      throw lineErr("MRP_CEILING", `Line ${i + 1}: selling price ${c.sellingRate.toFixed(2)} cannot be above the MRP ${en.input.mrp.toFixed(2)}`, 400);
    }
  }

  // ---- header + payments
  const before = headerView(p);
  const supplierless = p.supplierId == null;
  const newTotalP = toPaisa(totals.totalAmount);
  const oldTotalP = toPaisa(p.totalAmount);
  const diffP = newTotalP - oldTotalP;
  const paidAfter = supplierless ? totals.totalAmount : p.paidAmount;
  if (!supplierless && newTotalP < toPaisa(p.paidAmount)) {
    throw lineErr("TOTAL_BELOW_PAID", `The new total (${totals.totalAmount.toFixed(2)}) is less than the ${p.paidAmount.toFixed(2)} already paid against this purchase. Void the payment first.`, 409, { newTotal: totals.totalAmount, paid: p.paidAmount });
  }
  const after = headerView({
    subtotal: totals.subtotal,
    discountAmount: totals.discountAmount,
    invoiceDiscount: totals.invoiceDiscount,
    discountPercent: totals.discountPercent,
    roundOff: totals.roundOff,
    roundingAmount: totals.roundingAmount,
    vatAmount: totals.vatAmount,
    landedCharges: totals.landedCharges,
    totalAmount: totals.totalAmount,
    paidAmount: paidAfter,
    returnedAmount: p.returnedAmount,
  });

  // ---- supplier advance protection (never overridable by an acknowledgement)
  let supplier: { supplierId: number; name: string; balanceBefore: number; balanceAfter: number; unappliedCredit: number } | null = null;
  if (p.supplierId != null) {
    const st = await loadSupplierState(tx, p.supplierId);
    const tot = allocationTotals(st);
    let creditP = 0;
    for (const pay of st.payments) if (pay.status === "ACTIVE") creditP += toPaisa(pay.amount) - (tot.byPayment.get(pay.id) ?? 0);
    for (const r of st.returns) creditP += toPaisa(r.totalAmount) - (tot.byReturn.get(r.id) ?? 0);
    const balP = balancePaisa(st);
    if (diffP > 0 && creditP > 0) {
      throw lineErr(
        "SUPPLIER_ADVANCE_WOULD_APPLY",
        `This amendment raises the invoice by ${rs(diffP).toFixed(2)}, but ${st.supplier.name} has an unapplied advance of ${rs(creditP).toFixed(2)} that would be applied to it. Amendments never consume a supplier advance. Record the extra items as a new purchase, or use the advance deliberately first.`,
        409,
        { increase: rs(diffP), unappliedAdvance: rs(creditP) }
      );
    }
    supplier = { supplierId: p.supplierId, name: st.supplier.name, balanceBefore: rs(balP), balanceAfter: rs(balP + diffP), unappliedCredit: rs(creditP) };
  }

  // ---- batches: registry of every batch an entry may touch (current values read under lock)
  const keyOf = (medicineId: number, batchNumber: string) => `${medicineId}|${batchNumber}`;
  const wanted = targetKeys(state, req);
  const found = wanted.length ? await tx.medicineBatch.findMany({ where: { OR: wanted.map((k) => ({ medicineId: k.medicineId, batchNumber: k.batchNumber })) } }) : [];
  const dbBatches = new Map<string, (typeof found)[number]>();
  for (const b of found) dbBatches.set(keyOf(b.medicineId, b.batchNumber), b);
  for (const it of state.items) dbBatches.set(keyOf(it.batch.medicineId, it.batch.batchNumber), it.batch);

  const targets = new Map<string, Target>(); // key -> target
  const entryTarget = new Map<number, string>();
  const batchUpdates: Work["batchUpdates"] = [];
  const expiryUpdates: Work["expiryUpdates"] = [];
  const touchedByNew = new Set<number>(); // existing batch ids that new/moved lines merge into
  const registryFor = (medicineId: number, batchNumber: string): Target | undefined => targets.get(keyOf(medicineId, batchNumber));
  const sharedOf = (i: number): SharedValues => ({ purchaseRate: entries[i].input.purchaseRate, sellingRate: totals.computed[i].sellingRate, mrp: entries[i].input.mrp ?? null, landedCost: totals.computed[i].landedUnitCost });

  for (const [i, en] of entries.entries()) {
    if (!(en.kind === "added" || en.identityChanged)) continue;
    const key = keyOf(en.input.medicineId, en.input.batchNumber);
    let t = registryFor(en.input.medicineId, en.input.batchNumber);
    const line = { ...sharedOf(i), expiryDate: en.input.expiryDate };
    const label = `Line ${i + 1} (${en.medicineName}, batch ${en.input.batchNumber})`;
    if (!t) {
      const db = dbBatches.get(key);
      if (db) {
        t = { key, ref: `id:${db.id}`, existingId: db.id, batchNumber: db.batchNumber, medicineId: db.medicineId, values: { purchaseRate: db.purchaseRate, sellingRate: db.sellingRate, mrp: db.mrp, landedCost: db.landedCost, expiryDate: db.expiryDate }, startQty: db.quantity, createFromEntry: null };
      } else {
        t = { key, ref: `new:${key}`, existingId: null, batchNumber: en.input.batchNumber, medicineId: en.input.medicineId, values: { ...line }, startQty: 0, createFromEntry: i };
      }
      targets.set(key, t);
      if (t.existingId == null) {
        entryTarget.set(i, t.ref);
        en.decisions = [{ field: "purchaseRate", action: "SET_NEW", batchValue: null, lineValue: line.purchaseRate, reason: "New batch created with this line's values" }];
        continue;
      }
    }
    const d = decideNewLineBatch(t.values, line, label);
    if (d.action === "REJECT") throw lineErr(d.reject.code, d.reject.message, 409);
    en.decisions = d.decisions;
    entryTarget.set(i, t.ref);
    if (t.existingId != null) touchedByNew.add(t.existingId);
    if (d.action === "MERGE" && d.fillMrp && t.existingId != null) {
      batchUpdates.push({ batchId: t.existingId, field: "mrp", expected: null, next: line.mrp });
      t.values = { ...t.values, mrp: line.mrp };
    }
  }

  // ---- existing lines (same stock identity): may the batch follow a changed value?
  const itemUpdates: Work["itemUpdates"] = [];
  const valueChanges: unknown[] = [];
  const batchRefsWithDecisions = new Map<string, Decision[]>();
  let needsLineAck = false;
  for (const [i, en] of entries.entries()) {
    if (en.kind !== "existing") continue;
    const item = en.item!;
    const c = totals.computed[i];
    const newVals = { discount: rs(c.discountP), vat: rs(c.vatP), amount: rs(c.amountP), landedUnitCost: item.landedUnitCost == null ? null : c.landedUnitCost };
    const data: Prisma.PurchaseItemUncheckedUpdateInput = {};
    if (en.input.quantity !== item.quantity) data.quantity = en.input.quantity;
    if (en.input.freeQuantity !== item.freeQuantity) data.freeQuantity = en.input.freeQuantity;
    if (!sameNumber(en.input.purchaseRate, item.purchaseRate)) data.purchaseRate = en.input.purchaseRate;
    if (!sameNumber(c.sellingRate, item.sellingRate)) data.sellingRate = c.sellingRate;
    if (!sameNumber(en.input.mrp ?? null, item.mrp)) data.mrp = en.input.mrp ?? null;
    if (en.input.vatPercent !== (item.vatRate ?? null)) data.vatRate = en.input.vatPercent ?? null;
    if (toPaisa(newVals.discount) !== toPaisa(item.discount)) data.discount = newVals.discount;
    if (toPaisa(newVals.vat) !== toPaisa(item.vat)) data.vat = newVals.vat;
    if (toPaisa(newVals.amount) !== toPaisa(item.amount)) data.amount = newVals.amount;
    if (!sameNumber(newVals.landedUnitCost, item.landedUnitCost)) data.landedUnitCost = newVals.landedUnitCost;
    if (en.identityChanged) {
      /* batchId is set at apply time from the resolved target */
    }
    const financialChanged = "discount" in data || "vat" in data || "amount" in data || "landedUnitCost" in data;
    if (financialChanged && !en.edited) {
      needsLineAck = true;
      valueChanges.push({ purchaseItemId: item.id, medicineName: en.medicineName, cause: "INVOICE_RECALCULATION", before: { discount: item.discount, vat: item.vat, amount: item.amount, landedUnitCost: item.landedUnitCost }, after: newVals });
    } else if (financialChanged) {
      valueChanges.push({ purchaseItemId: item.id, medicineName: en.medicineName, cause: "EDIT", before: { discount: item.discount, vat: item.vat, amount: item.amount, landedUnitCost: item.landedUnitCost }, after: newVals });
    }
    if (Object.keys(data).length) itemUpdates.push({ id: item.id, data });

    if (!en.identityChanged) {
      // Shared batch values follow ONLY on a sole-owner batch whose value still equals this line's record (CAS).
      const old: SharedValues = { purchaseRate: item.purchaseRate, sellingRate: item.sellingRate, mrp: item.mrp, landedCost: item.landedUnitCost };
      const nxt: SharedValues = { purchaseRate: en.input.purchaseRate, sellingRate: c.sellingRate, mrp: en.input.mrp ?? null, landedCost: newVals.landedUnitCost };
      const expiryTo = en.changes.expiryDate ? en.input.expiryDate : null;
      const anyShared = (["purchaseRate", "sellingRate", "mrp", "landedCost"] as const).some((f) => !sameNumber(old[f], nxt[f]));
      if (anyShared || expiryTo) {
        const others = await tx.purchaseItem.findMany({ where: { batchId: item.batchId, id: { not: item.id }, purchase: { status: { not: "CANCELLED" } } }, select: { id: true } });
        const sole = others.every((o) => removeSet.has(o.id)) && !touchedByNew.has(item.batchId);
        const d = decideExistingLineBatchUpdate(item.batch, sole, old, nxt, expiryTo, `Line ${i + 1} (${en.medicineName})`);
        if (d.reject) throw lineErr(d.reject.code, d.reject.message, 409);
        en.decisions = d.decisions;
        for (const [f, v] of Object.entries(d.updates) as [SharedField, number | null][]) batchUpdates.push({ batchId: item.batchId, field: f, expected: item.batch[f], next: v });
        if (d.expiryUpdate) expiryUpdates.push({ batchId: item.batchId, expected: item.batch.expiryDate, next: d.expiryUpdate });
      }
      batchRefsWithDecisions.set(`id:${item.batchId}`, [...(batchRefsWithDecisions.get(`id:${item.batchId}`) ?? []), ...en.decisions]);
    }
  }

  // ---- stock operations (additive)
  const ops: Op[] = [];
  const refFor = (batchId: number) => `id:${batchId}`;
  for (const item of state.items.filter((i) => removeSet.has(i.id))) {
    ops.push({ kind: "DECREASE", ref: refFor(item.batchId), qty: item.quantity + item.freeQuantity, medicineId: item.medicineId, txType: "ADJUSTMENT", note: "line removed", line: `#${item.id}` });
  }
  for (const [i, en] of entries.entries()) {
    const units = en.input.quantity + en.input.freeQuantity;
    if (en.kind === "added") {
      ops.push({ kind: "INCREASE", ref: entryTarget.get(i)!, qty: units, medicineId: en.input.medicineId, txType: "PURCHASE", note: "line added", line: `new #${i + 1}` });
    } else if (en.identityChanged) {
      const item = en.item!;
      ops.push({ kind: "DECREASE", ref: refFor(item.batchId), qty: item.quantity + item.freeQuantity, medicineId: item.medicineId, txType: "ADJUSTMENT", note: "line moved to another batch (reversed)", line: `#${item.id}` });
      ops.push({ kind: "INCREASE", ref: entryTarget.get(i)!, qty: units, medicineId: en.input.medicineId, txType: "PURCHASE", note: "line moved to another batch (applied)", line: `#${item.id}` });
    } else {
      const delta = units - (en.item!.quantity + en.item!.freeQuantity);
      if (delta > 0) ops.push({ kind: "INCREASE", ref: refFor(en.item!.batchId), qty: delta, medicineId: en.input.medicineId, txType: "PURCHASE", note: "line quantity increased", line: `#${en.item!.id}` });
      if (delta < 0) ops.push({ kind: "DECREASE", ref: refFor(en.item!.batchId), qty: -delta, medicineId: en.input.medicineId, txType: "ADJUSTMENT", note: "line quantity reduced", line: `#${en.item!.id}` });
    }
  }

  // ---- availability (increases first, then decreases — the order the writes use)
  const startQty = new Map<string, number>();
  const batchInfo = new Map<string, { batchNumber: string; medicineId: number; created: boolean }>();
  for (const it of state.items) {
    startQty.set(refFor(it.batchId), it.batch.quantity);
    batchInfo.set(refFor(it.batchId), { batchNumber: it.batch.batchNumber, medicineId: it.batch.medicineId, created: false });
  }
  for (const t of targets.values()) {
    startQty.set(t.ref, t.startQty);
    batchInfo.set(t.ref, { batchNumber: t.batchNumber, medicineId: t.medicineId, created: t.existingId == null });
  }
  const inc = new Map<string, number>();
  const dec = new Map<string, number>();
  for (const o of ops) (o.kind === "INCREASE" ? inc : dec).set(o.ref, ((o.kind === "INCREASE" ? inc : dec).get(o.ref) ?? 0) + o.qty);
  const batches: unknown[] = [];
  for (const [ref, info] of batchInfo) {
    const q0 = startQty.get(ref) ?? 0;
    const q1 = q0 + (inc.get(ref) ?? 0) - (dec.get(ref) ?? 0);
    if (!inc.has(ref) && !dec.has(ref) && !(batchRefsWithDecisions.get(ref)?.length) && !entries.some((e, i) => entryTarget.get(i) === ref)) continue;
    if (q1 < 0) {
      throw lineErr("STOCK_ALREADY_USED", `Not enough stock of batch ${info.batchNumber} to take back ${dec.get(ref)} unit(s): only ${q0 + (inc.get(ref) ?? 0)} are on hand (the rest has been sold or moved).`, 409, { batchNumber: info.batchNumber, available: q0 + (inc.get(ref) ?? 0), needed: dec.get(ref) });
    }
    const decisions = [...(batchRefsWithDecisions.get(ref) ?? []), ...entries.flatMap((e, i) => (entryTarget.get(i) === ref ? e.decisions : []))];
    batches.push({ batchRef: ref, batchId: ref.startsWith("id:") ? Number(ref.slice(3)) : null, batchNumber: info.batchNumber, medicineId: info.medicineId, created: info.created, quantityBefore: q0, quantityAfter: q1, delta: q1 - q0, decisions });
  }

  // ---- acknowledgements / warnings
  const requiredAcknowledgements: AmendAck[] = needsLineAck ? ["LINE_VALUES_CHANGED"] : [];
  const warnings: string[] = [];
  for (const [i, en] of entries.entries()) {
    for (const d of en.decisions) if (d.action === "KEPT_EXISTING") warnings.push(`Line ${i + 1} (${en.medicineName}): batch ${d.field} stays ${d.batchValue ?? "unset"} (this line says ${d.lineValue ?? "unset"}). ${d.reason ?? ""}`.trim());
  }
  if (needsLineAck) warnings.push("Existing medicine lines you did not edit get new discount / VAT / amount / landed-cost values because the invoice was recalculated. Review them below and acknowledge.");

  const cash = supplierless
    ? { required: true, expectedDifference: rs(diffP), direction: diffP > 0 ? "ADDITIONAL_CASH_PAID" : diffP < 0 ? "CASH_REFUNDED" : "NONE" }
    : { required: false, expectedDifference: 0, direction: "NONE" };

  const lines = {
    added: entries.flatMap((e, i) => (e.kind === "added" ? [{ ...linePartFromEntry(e, totals.computed[i]), batch: { ref: entryTarget.get(i), decisions: e.decisions } }] : [])),
    edited: entries.flatMap((e, i) => (e.kind === "existing" && e.edited ? [{ ...linePart(e.item!), changes: e.changes, after: afterView(e, totals.computed[i]), batch: { moved: e.identityChanged, ref: entryTarget.get(i) ?? `id:${e.item!.batchId}`, decisions: e.decisions } }] : [])),
    removed: state.items.filter((i) => removeSet.has(i.id)).map(linePart),
    unchanged: entries.flatMap((e) => (e.kind === "existing" && !e.edited ? [e.item!.id] : [])),
    valueChanges,
  };

  const plan = {
    purchaseId: p.id,
    purchaseRef: purchaseRef(p),
    supplierless,
    header: {
      before,
      after,
      difference: {
        subtotal: rs(toPaisa(after.subtotal) - toPaisa(before.subtotal)),
        discount: rs(toPaisa(after.discountAmount) - toPaisa(before.discountAmount)),
        vat: rs(toPaisa(after.vatAmount) - toPaisa(before.vatAmount)),
        rounding: rs(toPaisa(after.roundingAmount) - toPaisa(before.roundingAmount)),
        landedCharges: rs(toPaisa(after.landedCharges) - toPaisa(before.landedCharges)),
        total: rs(diffP),
        due: rs(toPaisa(after.dueAmount) - toPaisa(before.dueAmount)),
      },
    },
    lines,
    stock: { movements: ops.map((o) => ({ batchRef: o.ref, medicineId: o.medicineId, type: o.txType, delta: o.kind === "INCREASE" ? o.qty : -o.qty, note: o.note, line: o.line })), batches },
    supplier,
    cash,
    requiredAcknowledgements,
    warnings,
  };
  const work: Work = { entries, removed: state.items.filter((i) => removeSet.has(i.id)), ops, targets, entryTarget, batchUpdates, expiryUpdates, itemUpdates, totals, supplierId: p.supplierId, purchaseRef: purchaseRef(p) };
  return { plan, work };
}

function linePartFromEntry(e: Entry, c: ReturnType<typeof computePurchaseTotals>["computed"][number]) {
  return {
    medicineId: e.input.medicineId,
    medicineName: e.medicineName,
    batchNumber: e.input.batchNumber,
    expiryDate: dayKey(e.input.expiryDate),
    quantity: e.input.quantity,
    freeQuantity: e.input.freeQuantity,
    purchaseRate: e.input.purchaseRate,
    sellingRate: c.sellingRate,
    mrp: e.input.mrp ?? null,
    vatRate: c.vatRate,
    discount: rs(c.discountP),
    vat: rs(c.vatP),
    amount: rs(c.amountP),
    landedUnitCost: c.landedUnitCost,
  };
}
function afterView(e: Entry, c: ReturnType<typeof computePurchaseTotals>["computed"][number]) {
  return linePartFromEntry(e, c);
}

export type AmendPlan = Awaited<ReturnType<typeof buildPlan>>["plan"];

/** Token input: the plan minus running balances (those are covered by the revision). */
function tokenView(plan: AmendPlan) {
  const clone = JSON.parse(JSON.stringify(plan)) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  for (const b of clone.stock.batches) {
    delete b.quantityBefore;
    delete b.quantityAfter;
  }
  if (clone.supplier) {
    delete clone.supplier.balanceBefore;
    delete clone.supplier.balanceAfter;
    delete clone.supplier.unappliedCredit;
  }
  return clone;
}

function normalizedRequest(req: PurchaseAmendRequest) {
  return {
    add: req.add,
    edit: [...req.edit].sort((a, b) => a.purchaseItemId - b.purchaseItemId),
    remove: [...req.remove].sort((a, b) => a - b),
    invoice: req.invoice ?? null,
  };
}

export function makeImpactToken(ctx: AmendCtx, revision: string, req: PurchaseAmendRequest, plan: AmendPlan): string {
  const view = { pharmacyId: ctx.pharmacyId, userId: ctx.actor.id, revision, request: normalizedRequest(req), plan: tokenView(plan) };
  return `i1:${createHmac("sha256", tokenKey()).update(canonical(view)).digest("hex")}`;
}

// ------------------------------------------------------------------------------------------
// locking helpers
// ------------------------------------------------------------------------------------------
async function lockPurchaseRow(tx: Tx, pharmacyId: number, purchaseId: number) {
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Purchase" WHERE "id" = ${purchaseId} AND "pharmacyId" = ${pharmacyId} FOR UPDATE`;
  if (!rows.length) throw httpError(404, "Purchase not found");
}
async function lockBatches(tx: Tx, pharmacyId: number, ids: number[]) {
  if (!ids.length) return;
  const sorted = [...new Set(ids)].sort((a, b) => a - b);
  await tx.$queryRaw`SELECT "id" FROM "MedicineBatch" WHERE "pharmacyId" = ${pharmacyId} AND "id" = ANY(${sorted}::int[]) ORDER BY "id" FOR UPDATE`;
}

// ------------------------------------------------------------------------------------------
// GET: preflight
// ------------------------------------------------------------------------------------------
export async function getAmendPreflight(tx: Tx, ctx: AmendCtx, purchaseId: number) {
  const state = await loadState(tx, purchaseId);
  const p = state.purchase;
  const blockers = findBlockers(state);
  const vatLock = await getVatLock(tx, ctx.pharmacyId);
  const locked = isInLockedPeriod(vatLock, p.purchaseDate);
  if (locked) blockers.push({ code: "VAT_PERIOD_LOCKED", message: `This purchase is in a VAT period locked through ${vatLock}.` });
  let unappliedCredit = 0;
  if (p.supplierId != null) {
    const st = await loadSupplierState(tx, p.supplierId);
    const tot = allocationTotals(st);
    let c = 0;
    for (const pay of st.payments) if (pay.status === "ACTIVE") c += toPaisa(pay.amount) - (tot.byPayment.get(pay.id) ?? 0);
    for (const r of st.returns) c += toPaisa(r.totalAmount) - (tot.byReturn.get(r.id) ?? 0);
    unappliedCredit = rs(c);
  }
  const lineCount = state.items.length;
  return {
    purchaseId: p.id,
    purchaseRef: purchaseRef(p),
    invoiceNo: p.invoiceNo,
    supplierId: p.supplierId,
    supplierName: state.supplier?.name ?? null,
    purchaseDate: ymd(p.purchaseDate),
    status: p.status,
    eligible: blockers.length === 0,
    blockers,
    revision: computeRevision(state),
    header: headerView(p),
    invoiceTerms: { discountPercent: p.discountPercent, invoiceDiscount: p.invoiceDiscount, roundOff: p.roundOff, landedCharges: p.landedCharges },
    requiresCashConfirmation: p.supplierId == null,
    requiresPassword: p.supplierId == null,
    supplierAdvance: p.supplierId == null ? null : { unappliedCredit, canIncreaseTotal: unappliedCredit === 0 },
    vatLock: { vatLockedThrough: vatLock, purchaseNepalDate: nepalDateString(p.purchaseDate), locked },
    lines: state.items.map((i) => ({
      ...linePart(i),
      batchQuantity: i.batch.quantity,
      removable: lineCount > 1 && i.batch.quantity >= i.quantity + i.freeQuantity,
      removableReason: lineCount <= 1 ? "An invoice must keep at least one line" : i.batch.quantity < i.quantity + i.freeQuantity ? "Part of this stock has already been sold or moved" : null,
    })),
  };
}

// ------------------------------------------------------------------------------------------
// POST: preview (dryRun) and execute
// ------------------------------------------------------------------------------------------
async function preChecks(tx: Tx, ctx: AmendCtx, state: State) {
  const blockers = findBlockers(state);
  if (blockers.length) throw httpError(409, blockers[0].message, { code: blockers[0].code, blockers });
  // VAT period lock — checked again here, inside the transaction, with the pharmacy row share-locked.
  await assertPurchaseDateOpen(tx, ctx.pharmacyId, state.purchase.purchaseDate, "Amending this purchase");
}

function checkRevision(state: State, req: PurchaseAmendRequest) {
  const rev = computeRevision(state);
  if (!safeEqual(rev, req.revision)) {
    throw httpError(409, "This purchase (or its stock / supplier balance) changed since you opened it. Reload it and review the amendment again.", { code: "STALE_REVISION", revision: rev });
  }
  return rev;
}

export async function previewAmendment(tx: Tx, ctx: AmendCtx, purchaseId: number, req: PurchaseAmendRequest) {
  const state = await loadState(tx, purchaseId);
  await preChecks(tx, ctx, state);
  const revision = checkRevision(state, req);
  const { plan } = await buildPlan(tx, ctx, state, req);
  return { dryRun: true, revision, impactToken: makeImpactToken(ctx, revision, req, plan), plan };
}

type Movement = { batchId: number; batchNumber: string; medicineId: number; type: "PURCHASE" | "ADJUSTMENT"; quantity: number; balanceAfter: number; note: string; line: string };

export async function executeAmendment(tx: Tx, ctx: AmendCtx, purchaseId: number, req: PurchaseAmendRequest) {
  const head = await tx.purchase.findUnique({ where: { id: purchaseId }, select: { supplierId: true } });
  if (!head) throw httpError(404, "Purchase not found");
  if (head.supplierId != null) await lockSupplier(tx, head.supplierId);
  await lockPurchaseRow(tx, ctx.pharmacyId, purchaseId);

  // Duplicate submission: the same key already produced an amendment -> return it, change nothing.
  const prior = await tx.auditLog.findFirst({
    where: { pharmacyId: ctx.pharmacyId, action: "PURCHASE_AMENDED", entity: "Purchase", entityId: String(purchaseId), metadata: { path: ["idempotencyKey"], equals: req.idempotencyKey! } },
    select: { metadata: true },
  });
  if (prior) {
    const meta = prior.metadata as { summary?: unknown } | null;
    return { replayed: true, purchaseId, summary: meta?.summary ?? null };
  }

  const first = await loadState(tx, purchaseId);
  if (first.purchase.supplierId !== head.supplierId) throw httpError(409, "The supplier of this purchase changed. Reload and try again.", { code: "STALE_REVISION" });
  await preChecks(tx, ctx, first);

  // Lock every batch this amendment can touch, in ascending id order, then re-read under the locks.
  const ids = first.items.map((i) => i.batchId);
  const wanted = targetKeys(first, req);
  if (wanted.length) {
    const rows = await tx.medicineBatch.findMany({ where: { OR: wanted.map((k) => ({ medicineId: k.medicineId, batchNumber: k.batchNumber })) }, select: { id: true } });
    ids.push(...rows.map((r) => r.id));
  }
  await lockBatches(tx, ctx.pharmacyId, ids);
  const state = await loadState(tx, purchaseId);
  await preChecks(tx, ctx, state);
  const revisionBefore = checkRevision(state, req);

  const { plan, work } = await buildPlan(tx, ctx, state, req);
  const expectedToken = makeImpactToken(ctx, revisionBefore, req, plan);
  if (!req.impactToken || !safeEqual(expectedToken, req.impactToken)) {
    throw httpError(409, "The impact of this amendment is different from the preview you confirmed (stock, batches or totals changed, or the request was altered). Preview it again.", { code: "IMPACT_CHANGED" });
  }
  const missing = plan.requiredAcknowledgements.filter((a) => !req.acknowledgements.includes(a));
  if (missing.length) throw httpError(409, "Acknowledge the changes to existing lines before confirming.", { code: "ACKNOWLEDGEMENT_REQUIRED", required: missing });

  // Supplier-less cash purchase: exact cash confirmation + the password verified by the route.
  let confirmedCash: number | null = null;
  if (plan.cash.required) {
    if (!ctx.reauthenticated) throw httpError(403, "Enter your password to confirm this cash purchase amendment", { code: "REAUTH_REQUIRED" });
    if (!req.cash) throw httpError(400, "Confirm the exact cash difference for this cash purchase", { code: "CASH_CONFIRMATION_REQUIRED", expectedDifference: plan.cash.expectedDifference });
    if (Math.round(req.cash.confirmedDifference * 100) !== Math.round(plan.cash.expectedDifference * 100)) {
      throw httpError(409, `The cash difference must be exactly ${plan.cash.expectedDifference.toFixed(2)} (${plan.cash.direction === "CASH_REFUNDED" ? "refund received" : plan.cash.direction === "ADDITIONAL_CASH_PAID" ? "additional cash paid" : "no change"}).`, { code: "CASH_DIFFERENCE_MISMATCH", expectedDifference: plan.cash.expectedDifference });
    }
    confirmedCash = req.cash.confirmedDifference;
  }

  // ------------------------------------------------------------------ writes
  const p = state.purchase;
  const refToId = new Map<string, number>();
  const resolve = (ref: string) => (ref.startsWith("id:") ? Number(ref.slice(3)) : refToId.get(ref)!);
  const reference = (suffix: string) => `${work.purchaseRef} (amended: ${suffix})`;
  const movements: Movement[] = [];
  const batchNumberOf = (batchId: number, fallback: string) => state.items.find((i) => i.batchId === batchId)?.batch.batchNumber ?? fallback;

  // 1. create batches that do not exist yet (quantity arrives through the increase below)
  for (const t of work.targets.values()) {
    if (t.existingId != null) continue;
    const v = t.values;
    const b = await tx.medicineBatch.create({
      data: { pharmacyId: ctx.pharmacyId, medicineId: t.medicineId, batchNumber: t.batchNumber, quantity: 0, purchaseRate: v.purchaseRate, sellingRate: v.sellingRate, expiryDate: new Date(v.expiryDate as string), supplierId: p.supplierId, mrp: v.mrp, landedCost: v.landedCost },
    });
    refToId.set(t.ref, b.id);
  }
  // 2. additions first, so a net-zero swap inside one batch never trips the stock check
  for (const op of work.ops.filter((o) => o.kind === "INCREASE")) {
    const batchId = resolve(op.ref);
    const after = await tx.medicineBatch.update({ where: { id: batchId }, data: { quantity: { increment: op.qty } }, select: { quantity: true, batchNumber: true } });
    await tx.stockTransaction.create({
      data: { pharmacyId: ctx.pharmacyId, medicineId: op.medicineId, batchId, type: "PURCHASE", quantity: op.qty, quantityIn: op.qty, balanceAfter: after.quantity, reference: reference(op.note), supplierId: p.supplierId ?? undefined, purchaseId, userId: ctx.actor.id },
    });
    movements.push({ batchId, batchNumber: after.batchNumber, medicineId: op.medicineId, type: "PURCHASE", quantity: op.qty, balanceAfter: after.quantity, note: op.note, line: op.line });
  }
  // 3. take-backs: conditional decrement — can never go below zero, whatever else is running
  for (const op of work.ops.filter((o) => o.kind === "DECREASE")) {
    const batchId = resolve(op.ref);
    const r = await tx.medicineBatch.updateMany({ where: { id: batchId, quantity: { gte: op.qty } }, data: { quantity: { decrement: op.qty } } });
    if (r.count !== 1) throw httpError(409, `Not enough stock of batch ${batchNumberOf(batchId, String(batchId))} to take back ${op.qty} unit(s): some of it has been sold or moved.`, { code: "STOCK_ALREADY_USED" });
    const after = await tx.medicineBatch.findUniqueOrThrow({ where: { id: batchId }, select: { quantity: true, batchNumber: true } });
    await tx.stockTransaction.create({
      data: { pharmacyId: ctx.pharmacyId, medicineId: op.medicineId, batchId, type: "ADJUSTMENT", quantity: -op.qty, quantityOut: op.qty, balanceAfter: after.quantity, reference: reference(op.note), supplierId: p.supplierId ?? undefined, purchaseId, userId: ctx.actor.id },
    });
    movements.push({ batchId, batchNumber: after.batchNumber, medicineId: op.medicineId, type: "ADJUSTMENT", quantity: -op.qty, balanceAfter: after.quantity, note: op.note, line: op.line });
  }
  // 4. shared batch values: compare-and-swap only (the WHERE clause is the "compare")
  for (const u of work.batchUpdates) {
    const r = await tx.medicineBatch.updateMany({ where: { id: u.batchId, [u.field]: u.expected } as Prisma.MedicineBatchWhereInput, data: { [u.field]: u.next } as Prisma.MedicineBatchUpdateManyMutationInput });
    if (r.count !== 1) throw httpError(409, "A batch value changed while saving. Nothing was changed; preview again.", { code: "BATCH_CHANGED" });
  }
  for (const u of work.expiryUpdates) {
    const r = await tx.medicineBatch.updateMany({ where: { id: u.batchId, expiryDate: u.expected }, data: { expiryDate: new Date(u.next) } });
    if (r.count !== 1) throw httpError(409, "A batch expiry changed while saving. Nothing was changed; preview again.", { code: "BATCH_CHANGED" });
  }
  // 5. lines: update in place (ids preserved), create only the added ones, delete only the removed ones
  for (const [i, en] of work.entries.entries()) {
    if (en.kind !== "existing" || !en.identityChanged) continue;
    const u = work.itemUpdates.find((x) => x.id === en.item!.id);
    const data = { batchId: resolve(work.entryTarget.get(i)!), medicineId: en.input.medicineId };
    if (u) Object.assign(u.data, data);
    else work.itemUpdates.push({ id: en.item!.id, data });
  }
  for (const u of work.itemUpdates) await tx.purchaseItem.update({ where: { id: u.id }, data: u.data });
  for (const [i, en] of work.entries.entries()) {
    if (en.kind !== "added") continue;
    const c = work.totals.computed[i];
    await tx.purchaseItem.create({
      data: {
        pharmacyId: ctx.pharmacyId, purchaseId, medicineId: en.input.medicineId, batchId: resolve(work.entryTarget.get(i)!),
        quantity: en.input.quantity, freeQuantity: en.input.freeQuantity, purchaseRate: en.input.purchaseRate, sellingRate: c.sellingRate,
        discount: rs(c.discountP), vat: rs(c.vatP), amount: rs(c.amountP), mrp: en.input.mrp ?? null, vatRate: c.vatRate, landedUnitCost: c.landedUnitCost,
      },
    });
  }
  for (const item of work.removed) await tx.purchaseItem.delete({ where: { id: item.id } });
  // 6. header. Reference, supplier invoice number, supplier, date and payment history are never touched.
  const t = work.totals;
  await tx.purchase.update({
    where: { id: purchaseId },
    data: {
      subtotal: t.subtotal, discountAmount: t.discountAmount, invoiceDiscount: t.invoiceDiscount, discountPercent: t.discountPercent, roundOff: t.roundOff,
      roundingAmount: t.roundingAmount, vatAmount: t.vatAmount, landedCharges: t.landedCharges, totalAmount: t.totalAmount,
      ...(p.supplierId == null ? { paidAmount: t.totalAmount } : {}),
    },
  });

  // 7. supplier ledger caches. Payments / allocations are not edited; we only verify that nothing moved.
  let supplierAfter: { balance: number; due: number } | null = null;
  if (p.supplierId != null) {
    await rebalanceSupplier(tx, p.supplierId);
    const fresh = await loadState(tx, purchaseId);
    if (toPaisa(fresh.purchase.paidAmount) !== toPaisa(p.paidAmount) || fresh.allocations.length !== state.allocations.length) {
      throw httpError(409, "This amendment would have applied a supplier payment or advance to the invoice. Nothing was changed.", { code: "SUPPLIER_ADVANCE_WOULD_APPLY" });
    }
    const st = await loadSupplierState(tx, p.supplierId);
    const expectedBalance = plan.supplier!.balanceAfter;
    if (toPaisa(rs(balancePaisa(st))) !== toPaisa(expectedBalance)) throw httpError(500, "Supplier balance does not reconcile after the amendment; nothing was changed.", { code: "LEDGER_MISMATCH" });
    supplierAfter = { balance: rs(balancePaisa(st)), due: rs(Math.max(0, balancePaisa(st))) };
  }

  // 8. invariants: lines add up to the header
  const finalState = await loadState(tx, purchaseId);
  const sumLines = finalState.items.reduce((s, i) => s + toPaisa(i.amount), 0);
  if (sumLines + toPaisa(finalState.purchase.roundingAmount) !== toPaisa(finalState.purchase.totalAmount)) throw httpError(500, "Invoice lines do not add up to the total after the amendment; nothing was changed.", { code: "TOTAL_MISMATCH" });
  const revisionAfter = computeRevision(finalState);

  // 9. audit — complete before / after, never the password
  const vatLock = await getVatLock(tx, ctx.pharmacyId);
  const summary = { purchaseId, purchaseRef: work.purchaseRef, totalBefore: plan.header.before.totalAmount, totalAfter: plan.header.after.totalAmount, revisionAfter };
  await audit(tx, {
    pharmacyId: ctx.pharmacyId,
    actor: ctx.actor,
    category: "BUSINESS",
    action: "PURCHASE_AMENDED",
    entity: "Purchase",
    entityId: purchaseId,
    reason: req.reason ?? null,
    request: ctx.req,
    metadata: JSON.parse(
      JSON.stringify({
        idempotencyKey: req.idempotencyKey,
        revisionBefore,
        revisionAfter,
        impactToken: req.impactToken,
        summary,
        invoice: { reference: work.purchaseRef, vendorInvoiceNo: p.invoiceNo, supplierId: p.supplierId, purchaseDate: ymd(p.purchaseDate), header: { before: plan.header.before, after: plan.header.after, difference: plan.header.difference } },
        request: normalizedRequest(req),
        lines: plan.lines,
        stock: { movements, batches: plan.stock.batches },
        batchDecisions: plan.stock.batches,
        payments: {
          paidBefore: p.paidAmount,
          paidAfter: finalState.purchase.paidAmount,
          dueBefore: plan.header.before.dueAmount,
          dueAfter: plan.header.after.dueAmount,
          allocationsBefore: state.allocations.map((a) => ({ id: a.id, paymentId: a.paymentId, amount: a.amount, source: a.payment?.source ?? null })),
          allocationsAfter: finalState.allocations.map((a) => ({ id: a.id, paymentId: a.paymentId, amount: a.amount, source: a.payment?.source ?? null })),
        },
        supplierBalance: plan.supplier ? { before: plan.supplier.balanceBefore, after: supplierAfter?.balance ?? plan.supplier.balanceAfter, unappliedAdvanceBefore: plan.supplier.unappliedCredit } : null,
        cash: plan.cash.required ? { expectedDifference: plan.cash.expectedDifference, confirmedDifference: confirmedCash, direction: plan.cash.direction, reauthenticated: true } : null,
        vatLock: { vatLockedThrough: vatLock, purchaseNepalDate: nepalDateString(p.purchaseDate), lockedPeriod: false },
        acknowledgements: req.acknowledgements,
        warnings: plan.warnings,
      })
    ),
  });

  return { replayed: false, purchaseId, revision: revisionAfter, summary, plan, movements, supplier: supplierAfter };
}

// ------------------------------------------------------------------------------------------
// retry wrapper for deadlocks / serialization failures / unique-batch races
// ------------------------------------------------------------------------------------------
export async function withAmendRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const code = (e as { code?: string } | null)?.code;
      const msg = String((e as Error | null)?.message ?? "");
      const retriable = code === "P2034" || code === "P2002" || /deadlock detected|could not serialize|40P01|40001/i.test(msg);
      if (!retriable) throw e;
      if (i >= attempts) throw httpError(409, "The system was busy with another change to the same stock. Nothing was changed; please try again.", { code: "AMEND_CONFLICT_RETRY" });
      await new Promise((r) => setTimeout(r, 25 * i + Math.floor(Math.random() * 25)));
    }
  }
}
