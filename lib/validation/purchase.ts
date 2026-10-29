import { z } from "zod";
import { amountOrZero, idempotencyKey, optionalText, paymentMethod, positiveId } from "./common";
import { parseAmount } from "../money";
import { httpError } from "../api-error";

const dateString = (field: string) =>
  z
    .string({ required_error: `${field} is required` })
    .regex(/^\d{4}-\d{2}-\d{2}/, `${field} must be a date (YYYY-MM-DD)`)
    .refine((v) => !Number.isNaN(new Date(v).getTime()), `${field} is not a valid date`);

export const purchaseLineInput = z.object({
  medicineId: positiveId,
  batchNumber: z.string({ required_error: "batchNumber is required" }).trim().min(1, "batchNumber is required").max(100),
  quantity: z.coerce.number().int("quantity must be a whole number").positive("quantity must be greater than zero"),
  freeQuantity: z.coerce.number().int("freeQuantity must be a whole number").min(0, "freeQuantity cannot be negative").default(0),
  purchaseRate: amountOrZero("purchaseRate"),
  sellingRate: z.unknown().optional(),
  discount: amountOrZero("discount"),
  vat: amountOrZero("vat"),
  expiryDate: dateString("expiryDate"),
  // Optional MRP printed on the pack (stored separately from selling price and cost).
  mrp: z
    .unknown()
    .optional()
    .transform((v) => (v === undefined || v === null || v === "" ? null : parseAmount(v, "mrp", { allowZero: true }))),
  // Optional manual rate for free units (information / printing only).
  ccRate: z
    .unknown()
    .optional()
    .transform((v) => (v === undefined || v === null || v === "" ? null : parseAmount(v, "ccRate", { allowZero: true }))),
});

export type PurchaseLineInput = z.output<typeof purchaseLineInput>;

/** One invoice-level discount (% or amount) and rounding to the rupee — all optional. */
const optionalNumber = (field: string, opts: { max?: number } = {}) =>
  z
    .unknown()
    .optional()
    .transform((v) => {
      if (v === undefined || v === null || v === "") return null;
      const n = typeof v === "number" ? v : typeof v === "string" && /^\s*\d+(\.\d+)?\s*$/.test(v) ? Number(v) : NaN;
      if (!Number.isFinite(n) || n < 0) throw httpError(400, `${field} must be a number of 0 or more`);
      if (opts.max !== undefined && n > opts.max) throw httpError(400, `${field} cannot be more than ${opts.max}`);
      return n;
    });
export const invoiceTermsShape = {
  discountPercent: optionalNumber("discountPercent", { max: 100 }),
  discountAmount: z
    .unknown()
    .optional()
    .transform((v) => (v === undefined || v === null || v === "" ? null : parseAmount(v, "discountAmount", { allowZero: true }))),
  roundOff: z.boolean().optional().default(false),
};

const optionalSupplierId = z
  .union([positiveId, z.null(), z.undefined(), z.literal("")])
  .transform((v) => (v ? Number(v) : null));

export const purchaseCreateInput = z.object({
  supplierId: optionalSupplierId,
  invoiceNo: optionalText(100),
  purchaseDate: z.unknown().optional(),
  paymentType: z.enum(["CASH", "CREDIT"]).default("CASH"),
  paidAmount: amountOrZero("paidAmount"),
  paymentMethod: z.union([paymentMethod, z.null(), z.undefined(), z.literal("")]).transform((v) => (v ? v : null)),
  paymentReference: optionalText(100),
  paidDate: z.unknown().optional(),
  creditDueDate: z.union([dateString("creditDueDate"), z.null(), z.undefined(), z.literal("")]).transform((v) => (v ? v : null)),
  invoiceFileUrl: z.union([z.string(), z.null(), z.undefined()]).transform((v) => v || null),
  invoiceFileName: optionalText(255),
  notes: optionalText(2000),
  items: z.array(purchaseLineInput, { required_error: "Add at least one item" }).min(1, "Add at least one item").max(500),
  ...invoiceTermsShape,
  idempotencyKey,
});

export const purchaseReturnInput = z.object({
  purchaseId: optionalSupplierId,
  supplierId: optionalSupplierId,
  reason: optionalText(500),
  items: z
    .array(
      z.object({
        medicineId: positiveId,
        batchId: positiveId,
        purchaseItemId: optionalSupplierId,
        quantity: z.coerce.number().int("quantity must be a whole number").positive("quantity must be greater than zero"),
      }),
      { required_error: "Add at least one item to return" }
    )
    .min(1, "Add at least one item to return"),
});
