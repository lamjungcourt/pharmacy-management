import { z } from "zod";
import { httpError } from "../api-error";
import { parseAmount } from "../money";

/** Throw a 400 listing the first validation problem in plain words. */
export function parseOrThrow<S extends z.ZodTypeAny>(schema: S, input: unknown): z.output<S> {
  const r = schema.safeParse(input);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = issue.path.length ? `${issue.path.join(".")}: ` : "";
    throw httpError(400, `${where}${issue.message}`);
  }
  return r.data;
}

export const optionalText = (max: number) =>
  z
    .union([z.string(), z.null(), z.undefined()])
    .transform((v) => (typeof v === "string" && v.trim() ? v.trim() : null))
    .refine((v) => v === null || v.length <= max, { message: `must be at most ${max} characters` });

export const idempotencyKey = z
  .string({ required_error: "idempotencyKey is required" })
  .trim()
  .min(8, "idempotencyKey is too short")
  .max(100, "idempotencyKey is too long");

export const positiveId = z.coerce.number().int().positive();

/** Supplier payment methods (SupplierPaymentMethod). Cash needs no external reference:
 * the SPR- receipt number is the proof. */
export const paymentMethod = z.enum(["CASH", "BANK", "CHEQUE", "WALLET", "CARD"], {
  errorMap: () => ({ message: "method must be one of CASH, BANK, CHEQUE, WALLET, CARD" }),
});

/** Strict money: number or numeric string, > 0, max 2 decimals. */
export const amount = (field: string) => z.unknown().transform((v) => parseAmount(v, field));
/** Same, but 0 allowed. */
export const amountOrZero = (field: string) => z.unknown().transform((v) => parseAmount(v ?? 0, field, { allowZero: true }));

function todayString(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

/**
 * Business date entered as YYYY-MM-DD. Today's date maps to "now" (keeps the real
 * time-of-day order of entries made today); other dates map to that day, the same
 * way the rest of the app stores purchase dates. Future dates are rejected.
 */
export function parseBusinessDate(value: unknown, field: string, opts: { allowFuture?: boolean } = {}): Date {
  if (value === undefined || value === null || value === "") return new Date();
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw httpError(400, `${field} must be a date (YYYY-MM-DD)`);
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw httpError(400, `${field} is not a valid date`);
  const today = todayString();
  if (!opts.allowFuture && value > today) throw httpError(400, `${field} cannot be in the future`);
  if (value === today) return new Date();
  return d;
}
