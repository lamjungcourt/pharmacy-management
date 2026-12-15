// RC3.2 Phase D — pure logic behind the purchase amendment screen (no React, no fetch).
// Keeping it here makes the rules testable: how the request is built from what the person typed,
// what is checked before asking the server, and how every server answer is explained.
// The SERVER stays the authority for every rule; nothing here replaces a server check.

export type PreflightLine = {
  purchaseItemId: number;
  medicineId: number;
  medicineName: string;
  batchId: number;
  batchNumber: string;
  expiryDate: string;
  quantity: number;
  freeQuantity: number;
  purchaseRate: number;
  sellingRate: number;
  mrp: number | null;
  vatRate: number | null;
  discount: number;
  vat: number;
  amount: number;
  landedUnitCost: number | null;
  batchQuantity: number;
  removable: boolean;
  removableReason: string | null;
};

export type Header = {
  subtotal: number;
  discountAmount: number;
  invoiceDiscount: number;
  discountPercent: number | null;
  roundOff: boolean;
  roundingAmount: number;
  vatAmount: number;
  landedCharges: number;
  totalAmount: number;
  paidAmount: number;
  returnedAmount: number;
  dueAmount: number;
};

export type Preflight = {
  purchaseId: number;
  purchaseRef: string;
  invoiceNo: string | null;
  supplierId: number | null;
  supplierName: string | null;
  purchaseDate: string;
  status: string;
  eligible: boolean;
  blockers: { code: string; message: string }[];
  revision: string;
  header: Header;
  invoiceTerms: { discountPercent: number | null; invoiceDiscount: number; roundOff: boolean; landedCharges: number };
  requiresCashConfirmation: boolean;
  requiresPassword: boolean;
  supplierAdvance: { unappliedCredit: number; canIncreaseTotal: boolean } | null;
  vatLock: { vatLockedThrough: string | null; purchaseNepalDate: string; locked: boolean };
  lines: PreflightLine[];
};

// ---- what the person types (everything is a string, as in the rest of the app's forms)
export type EditFields = {
  quantity: string;
  freeQuantity: string;
  purchaseRate: string;
  sellingRate: string;
  mrp: string;
  vatPercent: string;
  expiryDate: string;
  discount: string;
};
export type LineDraft = { itemId: number; removed: boolean; f: EditFields };
export type AddDraft = {
  key: string;
  medicineId: number;
  name: string;
  detail: string;
  vatExempt: boolean | null;
  batches: { batchNumber: string; expiryDate: string; quantity: number }[];
  batchNumber: string;
  expiryDate: string;
  quantity: string;
  freeQuantity: string;
  purchaseRate: string;
  sellingRate: string;
  mrp: string;
  vatPercent: string;
  discount: string;
};
export type TermsDraft = { landedCharges: string; discountMode: "none" | "percent" | "amount"; discountValue: string; roundOff: boolean };

export const money = (n: number | null | undefined) => (n == null || Number.isNaN(n) ? "—" : n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
export const signedMoney = (n: number) => (Math.abs(n) < 0.005 ? "0.00" : `${n > 0 ? "+" : "−"}${money(Math.abs(n))}`);
export const day = (s: string | null | undefined) => (s ? s.slice(0, 10) : "");

export function newKey(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID ? c.randomUUID() : `k-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export const initLines = (pre: Preflight): LineDraft[] =>
  pre.lines.map((l) => ({
    itemId: l.purchaseItemId,
    removed: false,
    f: {
      quantity: String(l.quantity),
      freeQuantity: String(l.freeQuantity),
      purchaseRate: String(l.purchaseRate),
      sellingRate: String(l.sellingRate),
      mrp: l.mrp != null ? String(l.mrp) : "",
      vatPercent: l.vatRate != null ? String(l.vatRate) : "",
      expiryDate: day(l.expiryDate),
      discount: String(l.discount),
    },
  }));

export function initTerms(pre: Preflight): TermsDraft {
  const t = pre.invoiceTerms;
  return {
    landedCharges: String(t.landedCharges ?? 0),
    discountMode: t.discountPercent != null ? "percent" : t.invoiceDiscount > 0 ? "amount" : "none",
    discountValue: t.discountPercent != null ? String(t.discountPercent) : t.invoiceDiscount > 0 ? String(t.invoiceDiscount) : "",
    roundOff: t.roundOff,
  };
}

/** True when the invoice carries ONE invoice-level discount (then lines have no discount of their own). */
export const usesInvoiceDiscount = (pre: Preflight) => pre.invoiceTerms.discountPercent != null || pre.invoiceTerms.invoiceDiscount > 0;

/** A new row for a medicine picked in the picker, pre-filled from the medicine's latest batch (as the purchase form does). */
export function newAddDraft(
  m: { id: number; name: string; strength?: string | null; dosageForm?: string | null; vatExempt?: boolean | null; batches?: { id: number; batchNumber: string; expiryDate: string; quantity: number; purchaseRate?: number | null; sellingRate: number; mrp?: number | null }[] },
  defaultVat: string
): AddDraft {
  const batches = m.batches ?? [];
  const last = [...batches].sort((a, b) => b.id - a.id)[0];
  return {
    key: newKey(),
    medicineId: m.id,
    name: m.name,
    detail: [m.strength, m.dosageForm].filter(Boolean).join(" "),
    vatExempt: m.vatExempt ?? null,
    batches: batches.map((b) => ({ batchNumber: b.batchNumber, expiryDate: day(b.expiryDate), quantity: b.quantity })),
    batchNumber: "",
    expiryDate: "",
    quantity: "",
    freeQuantity: "0",
    purchaseRate: last?.purchaseRate != null ? String(last.purchaseRate) : "",
    sellingRate: last ? String(last.sellingRate) : "",
    mrp: last?.mrp != null ? String(last.mrp) : "",
    vatPercent: m.vatExempt === false ? defaultVat : "",
    discount: "0",
  };
}

// ---- numbers
const isBlank = (s: string) => s.trim() === "";
const num = (s: string) => (isBlank(s) ? NaN : Number(s));
const isMoney = (s: string) => /^\d+(\.\d{1,2})?$/.test(s.trim());
const isWhole = (s: string) => /^\d+$/.test(s.trim());
const same = (a: string, b: string) => (isBlank(a) && isBlank(b)) || (!isBlank(a) && !isBlank(b) && Math.abs(Number(a) - Number(b)) < 1e-9);

export type Ops = { add: Record<string, unknown>[]; edit: Record<string, unknown>[]; remove: number[]; invoice?: Record<string, unknown> };
export type BuildResult = { ops: Ops; changed: boolean; errors: string[]; rowErrors: Record<string, string[]>; summary: { added: number; edited: number; removed: number; termsChanged: boolean } };

/**
 * Turn what the person typed into the amendment request, sending ONLY what really changed
 * (an untouched line is not sent at all, so the server leaves it, and its stock, alone).
 * Returns client-side problems so obvious mistakes are explained before a round trip.
 */
export function buildOps(pre: Preflight, lines: LineDraft[], adds: AddDraft[], terms: TermsDraft): BuildResult {
  const errors: string[] = [];
  const rowErrors: Record<string, string[]> = {};
  const rowErr = (key: string, msg: string) => (rowErrors[key] ||= []).push(msg);
  const byId = new Map(pre.lines.map((l) => [l.purchaseItemId, l]));
  const invoiceDisc = usesInvoiceDiscount(pre);
  const ops: Ops = { add: [], edit: [], remove: [] };

  for (const d of lines) {
    const orig = byId.get(d.itemId);
    if (!orig) continue;
    const key = `line-${d.itemId}`;
    if (d.removed) {
      ops.remove.push(d.itemId);
      continue;
    }
    const f = d.f;
    const e: Record<string, unknown> = { purchaseItemId: d.itemId };
    if (!same(f.quantity, String(orig.quantity))) {
      if (!isWhole(f.quantity) || Number(f.quantity) < 1) rowErr(key, "Quantity must be a whole number of 1 or more (use Remove to take the line off)");
      else e.quantity = Number(f.quantity);
    }
    if (!same(f.freeQuantity, String(orig.freeQuantity))) {
      if (!isWhole(f.freeQuantity)) rowErr(key, "Free quantity must be a whole number (0 or more)");
      else e.freeQuantity = Number(f.freeQuantity);
    }
    if (!same(f.purchaseRate, String(orig.purchaseRate))) {
      if (!isMoney(f.purchaseRate)) rowErr(key, "Buying rate must be an amount with at most 2 decimals");
      else e.purchaseRate = Number(f.purchaseRate);
    }
    if (!same(f.sellingRate, String(orig.sellingRate))) {
      if (!isMoney(f.sellingRate)) rowErr(key, "Selling rate must be an amount with at most 2 decimals");
      else e.sellingRate = Number(f.sellingRate);
    }
    const origMrp = orig.mrp != null ? String(orig.mrp) : "";
    if (!same(f.mrp, origMrp)) {
      if (isBlank(f.mrp)) e.mrp = null;
      else if (!isMoney(f.mrp)) rowErr(key, "MRP must be an amount with at most 2 decimals");
      else e.mrp = Number(f.mrp);
    }
    const origVat = orig.vatRate != null ? String(orig.vatRate) : "";
    if (!same(f.vatPercent, origVat)) {
      const v = isBlank(f.vatPercent) ? 0 : num(f.vatPercent);
      if (!(v >= 0 && v <= 100)) rowErr(key, "VAT % must be between 0 and 100");
      else e.vatPercent = v;
    }
    if (day(f.expiryDate) !== day(orig.expiryDate)) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(f.expiryDate)) rowErr(key, "Enter the expiry date");
      else e.expiryDate = f.expiryDate;
    }
    if (!invoiceDisc && !same(f.discount, String(orig.discount))) {
      if (!isMoney(f.discount)) rowErr(key, "Discount must be an amount with at most 2 decimals");
      else e.discount = Number(f.discount);
    }
    if (Object.keys(e).length > 1) ops.edit.push(e);
  }

  for (const [i, a] of adds.entries()) {
    const key = `add-${a.key}`;
    const label = `New line ${i + 1} (${a.name})`;
    if (isBlank(a.batchNumber)) rowErr(key, `${label}: enter the batch number`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(a.expiryDate)) rowErr(key, `${label}: enter the expiry date`);
    if (!isWhole(a.quantity) || Number(a.quantity) < 1) rowErr(key, `${label}: quantity must be a whole number of 1 or more`);
    if (!isWhole(a.freeQuantity)) rowErr(key, `${label}: free quantity must be a whole number (0 or more)`);
    if (!isMoney(a.purchaseRate)) rowErr(key, `${label}: enter the buying rate`);
    const selling = isBlank(a.sellingRate) ? a.purchaseRate : a.sellingRate;
    if (!isMoney(selling)) rowErr(key, `${label}: enter the selling rate`);
    if (!isBlank(a.mrp) && !isMoney(a.mrp)) rowErr(key, `${label}: MRP must be an amount with at most 2 decimals`);
    const vp = isBlank(a.vatPercent) ? 0 : num(a.vatPercent);
    if (!(vp >= 0 && vp <= 100)) rowErr(key, `${label}: VAT % must be between 0 and 100`);
    if (!invoiceDisc && !isMoney(a.discount || "0")) rowErr(key, `${label}: discount must be an amount with at most 2 decimals`);
    if (invoiceDisc && Number(a.discount || 0) > 0) rowErr(key, `${label}: this invoice has one invoice-level discount, so a line cannot have its own`);
    const line: Record<string, unknown> = {
      medicineId: a.medicineId,
      batchNumber: a.batchNumber.trim(),
      expiryDate: a.expiryDate,
      quantity: Number(a.quantity),
      freeQuantity: Number(a.freeQuantity || 0),
      purchaseRate: Number(a.purchaseRate),
      sellingRate: Number(selling),
    };
    if (!isBlank(a.mrp)) line.mrp = Number(a.mrp);
    if (!isBlank(a.vatPercent)) line.vatPercent = Number(a.vatPercent);
    if (!invoiceDisc && Number(a.discount || 0) > 0) line.discount = Number(a.discount);
    ops.add.push(line);
  }

  // invoice-level terms: sent only when something differs
  const t0 = initTerms(pre);
  const termsChanged =
    !same(terms.landedCharges, t0.landedCharges) ||
    terms.roundOff !== t0.roundOff ||
    terms.discountMode !== t0.discountMode ||
    (terms.discountMode !== "none" && !same(terms.discountValue, t0.discountValue));
  if (termsChanged) {
    const inv: Record<string, unknown> = {};
    if (!isBlank(terms.landedCharges) && !isMoney(terms.landedCharges)) errors.push("Landed charges must be an amount with at most 2 decimals");
    else inv.landedCharges = isBlank(terms.landedCharges) ? 0 : Number(terms.landedCharges);
    inv.roundOff = terms.roundOff;
    if (terms.discountMode === "none") {
      inv.discountPercent = null;
      inv.discountAmount = null;
    } else if (terms.discountMode === "percent") {
      const p = num(terms.discountValue);
      if (!(p >= 0 && p <= 100)) errors.push("Invoice discount % must be between 0 and 100");
      inv.discountPercent = p;
      inv.discountAmount = null;
    } else {
      if (!isMoney(terms.discountValue)) errors.push("Invoice discount must be an amount with at most 2 decimals");
      inv.discountAmount = Number(terms.discountValue);
      inv.discountPercent = null;
    }
    ops.invoice = inv;
  }

  const remaining = pre.lines.length - ops.remove.length + ops.add.length;
  if (remaining < 1) errors.push("An invoice must keep at least one medicine line");
  for (const l of pre.lines) {
    if (ops.remove.includes(l.purchaseItemId) && !l.removable && l.removableReason && !l.removableReason.startsWith("An invoice")) {
      rowErr(`line-${l.purchaseItemId}`, `${l.medicineName}: ${l.removableReason}`);
    }
  }
  const changed = ops.add.length + ops.edit.length + ops.remove.length > 0 || !!ops.invoice;
  return { ops, changed, errors: [...errors, ...Object.values(rowErrors).flat()], rowErrors, summary: { added: ops.add.length, edited: ops.edit.length, removed: ops.remove.length, termsChanged: !!ops.invoice } };
}

// ---- how server answers are explained
export type ErrKind = "stale" | "ack" | "auth" | "cash" | "retry" | "session" | "subscription" | "blocked" | "validation" | "unknown";
export type ErrInfo = { kind: ErrKind; code?: string; message: string };

const BLOCKED = new Set([
  "VAT_PERIOD_LOCKED", "PURCHASE_HAS_RETURNS", "PURCHASE_VOIDED", "FOREIGN_ALLOCATIONS", "CASH_PURCHASE_NOT_PAID",
  "SUPPLIER_ADVANCE_WOULD_APPLY", "TOTAL_BELOW_PAID", "STOCK_ALREADY_USED", "BATCH_EXPIRY_MISMATCH", "BATCH_SHARED_EXPIRY",
  "BATCH_CHANGED", "MEDICINE_INACTIVE", "MEDICINE_NOT_FOUND", "UNKNOWN_LINE", "INVOICE_WOULD_BE_EMPTY", "MRP_CEILING",
  "LEDGER_MISMATCH", "TOTAL_MISMATCH",
]);

/** `status` 0 means the request never got an answer (network failure). */
export function describeError(status: number, body: { error?: string; code?: string } | null | undefined): ErrInfo {
  const code = body?.code;
  const msg = body?.error;
  if (status === 0) return { kind: "retry", message: "The connection was lost, so we cannot tell whether the amendment was saved. Press “Try again”: it is safe and will not be applied twice." };
  if (status === 401) return { kind: "session", code, message: "Your session has ended. Sign in again, then reopen this purchase." };
  if (status === 402 || code === "SUBSCRIPTION_EXPIRED") return { kind: "subscription", code, message: msg ?? "Your subscription has expired, so changes are blocked until it is renewed." };
  if (code === "STALE_REVISION" || code === "IMPACT_CHANGED") return { kind: "stale", code, message: "This invoice, its stock or the supplier balance changed since you opened it. We reloaded it — please review the amendment again. Nothing was saved." };
  if (code === "ACKNOWLEDGEMENT_REQUIRED") return { kind: "ack", code, message: msg ?? "Tick the acknowledgement before confirming." };
  if (code === "REAUTH_FAILED" || code === "REAUTH_REQUIRED" || code === "REAUTH_LOCKED" || status === 429) return { kind: "auth", code, message: msg ?? "Password is not correct" };
  if (code === "CASH_DIFFERENCE_MISMATCH" || code === "CASH_CONFIRMATION_REQUIRED" || code === "CASH_NOT_APPLICABLE") return { kind: "cash", code, message: msg ?? "Confirm the exact cash difference." };
  if (code === "AMEND_CONFLICT_RETRY" || status >= 500) return { kind: "retry", code, message: (msg && code === "AMEND_CONFLICT_RETRY" ? msg : "The server could not finish this amendment. Nothing was changed. Press “Try again”; if it keeps happening, contact support.") };
  if (code && BLOCKED.has(code)) return { kind: "blocked", code, message: msg ?? "This amendment is not allowed." };
  if (status === 403) return { kind: "blocked", code, message: msg ?? "Only a Pharmacy Admin can amend a purchase." };
  if (status === 404) return { kind: "blocked", code, message: "This purchase could not be found." };
  if (status === 409) return { kind: "blocked", code, message: msg ?? "This amendment conflicts with the current records. Nothing was changed." };
  return { kind: "validation", code, message: msg ?? "Some of the values are not valid. Please check them and try again." };
}

// ---- plain-language wording for batch decisions (shown in the impact preview)
export const fieldLabel: Record<string, string> = { purchaseRate: "Buying rate", sellingRate: "Selling rate", mrp: "MRP", landedCost: "Landed cost", expiryDate: "Expiry" };
export function describeDecision(d: { field: string; action: string; batchValue: number | string | null; lineValue: number | string | null }): string {
  const f = fieldLabel[d.field] ?? d.field;
  const v = (x: number | string | null) => (x == null ? "not set" : typeof x === "number" ? money(x) : x);
  switch (d.action) {
    case "MATCH": return `${f}: same as the batch (${v(d.batchValue)})`;
    case "UPDATED": return `${f}: batch updated ${v(d.batchValue)} → ${v(d.lineValue)} (this is the only purchase of the batch)`;
    case "KEPT_EXISTING": return `${f}: batch keeps ${v(d.batchValue)}; this line records ${v(d.lineValue)}`;
    case "SET_NEW": return `${f}: ${d.batchValue == null ? "batch had none — set to" : "set to"} ${v(d.lineValue)}`;
    default: return `${f}: ${d.action}`;
  }
}

/** Cash confirmation typed by the person: must be the exact signed amount (never pre-filled). */
export function parseCashInput(s: string): number | null {
  const t = s.trim().replace(/^\+/, "").replace(/\u2212/g, "-");
  if (!/^-?\d+(\.\d{1,2})?$/.test(t)) return null;
  return Number(t);
}

// ---- the server's impact preview, as the screen reads it (JSON from POST ...{dryRun:true})
export type DecisionView = { field: string; action: string; batchValue: number | string | null; lineValue: number | string | null; reason?: string };
export type LineView = {
  purchaseItemId?: number;
  medicineId: number;
  medicineName: string;
  batchNumber: string;
  expiryDate: string;
  quantity: number;
  freeQuantity: number;
  purchaseRate: number;
  sellingRate: number;
  mrp: number | null;
  vatRate: number | null;
  discount: number;
  vat: number;
  amount: number;
  landedUnitCost: number | null;
};
export type ValueSet = { discount: number; vat: number; amount: number; landedUnitCost: number | null };
export type PlanView = {
  purchaseRef: string;
  supplierless: boolean;
  header: {
    before: Header;
    after: Header;
    difference: { subtotal: number; discount: number; vat: number; rounding: number; landedCharges: number; total: number; due: number };
  };
  lines: {
    added: (LineView & { batch: { ref: string; decisions: DecisionView[] } })[];
    edited: (LineView & { changes: Record<string, { from: unknown; to: unknown }>; after: LineView; batch: { moved: boolean; ref: string; decisions: DecisionView[] } })[];
    removed: LineView[];
    unchanged: number[];
    valueChanges: { purchaseItemId: number; medicineName: string; cause: "EDIT" | "INVOICE_RECALCULATION"; before: ValueSet; after: ValueSet }[];
  };
  stock: {
    movements: { batchRef: string; medicineId: number; type: "PURCHASE" | "ADJUSTMENT"; delta: number; note: string; line: string }[];
    batches: { batchRef: string; batchId: number | null; batchNumber: string; medicineId: number; created: boolean; quantityBefore: number; quantityAfter: number; delta: number; decisions: DecisionView[] }[];
  };
  supplier: { supplierId: number; name: string; balanceBefore: number; balanceAfter: number; unappliedCredit: number } | null;
  cash: { required: boolean; expectedDifference: number; direction: "ADDITIONAL_CASH_PAID" | "CASH_REFUNDED" | "NONE" };
  requiredAcknowledgements: string[];
  warnings: string[];
};
export type PreviewResult = { dryRun: true; revision: string; impactToken: string; plan: PlanView };

export const changeLabel: Record<string, string> = {
  medicineId: "Medicine", batchNumber: "Batch", quantity: "Quantity", freeQuantity: "Free quantity", purchaseRate: "Buying rate",
  sellingRate: "Selling rate", discount: "Discount", vat: "VAT amount", vatPercent: "VAT %", mrp: "MRP", expiryDate: "Expiry",
};
