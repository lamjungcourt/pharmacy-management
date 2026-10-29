import { z } from "zod";
import { amount, amountOrZero, idempotencyKey, optionalText, paymentMethod } from "./common";

export const supplierPaymentInput = z.object({
  amount: amount("amount"),
  paidDate: z.unknown().optional(),
  method: paymentMethod,
  reference: optionalText(100),
  notes: optionalText(500),
  // Approved rule: payments are allocated automatically, oldest dues first (FIFO).
  // A specific purchase cannot be chosen — reject rather than silently ignore it.
  purchaseId: z
    .unknown()
    .refine((v) => v === undefined || v === null || v === "", {
      message: "Payments are applied automatically to the oldest dues first (FIFO); a specific purchase cannot be chosen",
    })
    .transform(() => null),
  idempotencyKey,
});

export const voidInput = z.object({
  reason: z
    .string({ required_error: "reason is required" })
    .trim()
    .min(3, "reason must be at least 3 characters")
    .max(500, "reason must be at most 500 characters"),
});

export const supplierFields = z.object({
  name: z.string({ required_error: "Name is required" }).trim().min(1, "Name is required").max(200),
  company: optionalText(200),
  contactPerson: optionalText(200),
  phone: optionalText(50),
  address: optionalText(500),
  email: optionalText(200),
  panVat: optionalText(50),
  pan: optionalText(50),
  vatNo: optionalText(50),
  regNo: optionalText(50),
  paymentTerms: optionalText(200),
  notes: optionalText(1000),
});

export const supplierCreateInput = supplierFields.extend({
  openingBalance: amountOrZero("openingBalance"),
});
