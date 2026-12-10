import { z } from "zod";
import { idempotencyKey, positiveId } from "./common";
import { purchaseLineInput } from "./purchase";
import { parseAmount } from "../money";
import { httpError } from "../api-error";

// Strict request schema for POST /api/purchases/[id]/amend. Every object is .strict(): an unknown
// key is a 400, not silently ignored (so a typo like "quantiy" can never be dropped). The one
// tolerated legacy key is `ccRate` on added lines (RC3.2 removes CC Rate from the UI; old clients
// may still send it) — it is accepted and ignored, never stored.
//
// The invoice reference (purchase id), the supplier invoice number, the supplier and the purchase
// date are NOT editable here, so they cannot appear in the request at all.

const dateString = (field: string) =>
  z
    .string({ invalid_type_error: `${field} must be a date (YYYY-MM-DD)` })
    .regex(/^\d{4}-\d{2}-\d{2}/, `${field} must be a date (YYYY-MM-DD)`)
    .refine((v) => !Number.isNaN(new Date(v).getTime()), `${field} is not a valid date`);

/** A signed rupee amount with at most 2 decimals (cash difference: + paid more, − refunded). */
export function parseSignedAmount(value: unknown, field: string): number {
  if (typeof value === "string" && /^\s*-\s*\d/.test(value)) return -parseAmount(value.replace("-", ""), field, { allowZero: true });
  if (typeof value === "number" && value < 0) return -parseAmount(-value, field, { allowZero: true });
  return parseAmount(value, field, { allowZero: true });
}

const percent = (field: string) => (v: unknown) => {
  if (v === undefined) return undefined;
  if (v === null || v === "") return null;
  const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
  if (!Number.isFinite(n) || n < 0 || n > 100 || Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) {
    throw httpError(400, `${field} must be between 0 and 100 with at most 2 decimals`);
  }
  return n;
};

// ---- added line: the same rules as a purchase line on a new purchase
const { ccRate: _legacyCcRate, ...addShape } = purchaseLineInput.shape;
void _legacyCcRate;
export const amendAddLine = z.object({ ...addShape, ccRate: z.unknown().optional() }).strict();

// ---- edited line: every field optional; absent = unchanged, null = clear (MRP / VAT %)
export const amendEditLine = z
  .object({
    purchaseItemId: positiveId,
    medicineId: positiveId.optional(),
    batchNumber: z.string().trim().min(1, "batchNumber cannot be empty").max(100).optional(),
    quantity: purchaseLineInput.shape.quantity.optional(),
    freeQuantity: purchaseLineInput.shape.freeQuantity.optional(),
    purchaseRate: z.unknown().optional().transform((v) => (v === undefined ? undefined : parseAmount(v, "purchaseRate", { allowZero: true }))),
    sellingRate: z.unknown().optional().transform((v) => (v === undefined ? undefined : parseAmount(v, "sellingRate", { allowZero: true }))),
    discount: z.unknown().optional().transform((v) => (v === undefined ? undefined : parseAmount(v, "discount", { allowZero: true }))),
    vat: z.unknown().optional().transform((v) => (v === undefined ? undefined : parseAmount(v, "vat", { allowZero: true }))),
    vatPercent: z.unknown().optional().transform(percent("VAT %")),
    mrp: z.unknown().optional().transform((v) => (v === undefined ? undefined : v === null || v === "" ? null : parseAmount(v, "mrp", { allowZero: true }))),
    expiryDate: dateString("expiryDate").optional(),
  })
  .strict();

// ---- invoice-level terms; only keys that are present are applied
const amendInvoiceTerms = z
  .object({
    discountPercent: z.unknown().optional(),
    discountAmount: z.unknown().optional(),
    roundOff: z.boolean().optional(),
    landedCharges: z.unknown().optional(),
  })
  .strict();

export type AmendInvoiceTerms = { discountPercent?: number | null; discountAmount?: number | null; roundOff?: boolean; landedCharges?: number };

function parseInvoiceTerms(raw: z.output<typeof amendInvoiceTerms>): AmendInvoiceTerms {
  const out: AmendInvoiceTerms = {};
  if (raw.discountPercent !== undefined) out.discountPercent = percent("discountPercent")(raw.discountPercent) as number | null;
  if (raw.discountAmount !== undefined) out.discountAmount = raw.discountAmount === null || raw.discountAmount === "" ? null : parseAmount(raw.discountAmount, "discountAmount", { allowZero: true });
  if (raw.roundOff !== undefined) out.roundOff = raw.roundOff;
  if (raw.landedCharges !== undefined) out.landedCharges = raw.landedCharges === null || raw.landedCharges === "" ? 0 : parseAmount(raw.landedCharges, "landedCharges", { allowZero: true });
  return out;
}

export const AMEND_ACK_CODES = ["LINE_VALUES_CHANGED"] as const;
export type AmendAck = (typeof AMEND_ACK_CODES)[number];

export const purchaseAmendInput = z
  .object({
    /** true = compute and return the impact preview + token, change nothing. */
    dryRun: z.boolean().default(false),
    /** From GET .../amend (or a previous preview). */
    revision: z.string().min(8, "revision is required").max(200),
    /** From the dry-run of this exact request. Required to execute. */
    impactToken: z.string().min(8).max(300).optional(),
    reason: z.string().max(500, "reason must be at most 500 characters").optional(),
    idempotencyKey: idempotencyKey.optional(),
    add: z.array(amendAddLine).max(500).default([]),
    edit: z.array(amendEditLine).max(500).default([]),
    remove: z.array(positiveId).max(500).default([]),
    invoice: amendInvoiceTerms.optional(),
    acknowledgements: z.array(z.enum(AMEND_ACK_CODES)).max(10).default([]),
    /** Supplier-less (cash) purchases only. The password is verified and discarded. */
    cash: z
      .object({
        confirmedDifference: z.unknown().transform((v) => parseSignedAmount(v, "confirmedDifference")),
        password: z.string().min(1, "password is required").max(200),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((b, ctx) => {
    const issue = (message: string, path: (string | number)[] = []) => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path });
    const editIds = b.edit.map((e) => e.purchaseItemId);
    if (new Set(editIds).size !== editIds.length) issue("A purchase line can be edited only once per request", ["edit"]);
    if (new Set(b.remove).size !== b.remove.length) issue("A purchase line can be removed only once per request", ["remove"]);
    if (b.remove.some((id) => editIds.includes(id))) issue("A line cannot be both edited and removed", ["remove"]);
    if (!b.add.length && !b.edit.length && !b.remove.length && !b.invoice) issue("Nothing to amend: add, edit, remove a line or change the invoice terms");
    if (!b.dryRun) {
      if (!b.impactToken) issue("impactToken is required: preview the amendment first (dryRun: true)", ["impactToken"]);
      if (!b.idempotencyKey) issue("idempotencyKey is required", ["idempotencyKey"]);
      if (!b.reason || b.reason.trim().length < 5) issue("Enter the reason for this amendment (at least 5 characters)", ["reason"]);
    }
    for (const [i, e] of b.edit.entries()) {
      const { purchaseItemId: _id, ...rest } = e;
      void _id;
      if (Object.values(rest).every((v) => v === undefined)) issue("This edit changes nothing", ["edit", i]);
    }
  })
  .transform((b) => ({ ...b, reason: b.reason?.trim(), invoice: b.invoice ? parseInvoiceTerms(b.invoice) : undefined }));

export type PurchaseAmendRequest = z.output<typeof purchaseAmendInput>;
export type AmendAddLine = z.output<typeof amendAddLine>;
export type AmendEditLine = z.output<typeof amendEditLine>;

