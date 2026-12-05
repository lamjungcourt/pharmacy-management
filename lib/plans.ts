// Subscription plan input (Super Admin). Plans are never deleted, only deactivated.
import { z } from "zod";
import { httpError } from "@/lib/api-error";

const price = z
  .union([z.number(), z.string(), z.null()])
  .transform((v) => (v === null || v === "" ? null : Number(v)))
  .refine((v) => v === null || (Number.isFinite(v) && v >= 0 && v <= 10_000_000 && Math.round(v * 100) === v * 100), "Price must be 0 or more with at most 2 decimals");

const base = z.object({
  code: z.string().trim().toUpperCase().regex(/^[A-Z0-9_]{2,30}$/, "Code: 2–30 letters, digits or _"),
  name: z.string().trim().min(2).max(60),
  description: z.string().trim().max(300).nullable().optional().transform((v) => v || null),
  months: z.coerce.number().int().min(1).max(36),
  price: price.optional(),
  isActive: z.boolean().optional(),
  sortOrder: z.coerce.number().int().min(0).max(10_000).optional(),
});

function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const r = schema.safeParse(input);
  if (!r.success) throw httpError(400, r.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; "));
  return r.data;
}

export const parsePlan = (input: unknown) => parse(base, input);
export const parsePlanPatch = (input: unknown) => {
  const v = parse(base.omit({ code: true }).partial(), input);
  if (Object.keys(v).length === 0) throw httpError(400, "Nothing to change");
  return v;
};
