// Editing supplier / customer details (name, contacts...). Records are always updated
// by their stable id; history (purchases, sales, payments, returns, ledgers) links by id
// and is never touched, so a new name shows everywhere automatically.
//
// Duplicate rules are the ones the Import already uses (lib/import-export/importers.ts):
//   supplier: another supplier of this pharmacy with the same name (case/space-insensitive)
//   customer: another customer of this pharmacy with the same name AND the same phone
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { httpError } from "@/lib/api-error";
import { norm } from "@/lib/import-export/values";

type Tx = Prisma.TransactionClient;

export const phoneKey = (p: string | null | undefined) => (p ?? "").replace(/[^\d+]/g, "");

/** Throws 409 when another supplier (active or archived) already has this name. */
export async function assertSupplierNameFree(tx: Tx, name: string, exceptId: number) {
  const target = norm(name);
  const others = await tx.supplier.findMany({ where: { id: { not: exceptId } }, select: { id: true, name: true, isActive: true } });
  const clash = others.find((s) => norm(s.name) === target);
  if (clash) {
    throw httpError(409, `Another supplier is already named '${clash.name}'${clash.isActive ? "" : " (archived)"}. Use a different name.`, { field: "name" });
  }
}

/** Throws 409 when another customer already has the same name and phone. */
export async function assertCustomerUnique(tx: Tx, name: string, phone: string | null, exceptId: number) {
  const target = `${norm(name)}|${phoneKey(phone)}`;
  const others = await tx.customer.findMany({ where: { id: { not: exceptId } }, select: { id: true, name: true, phone: true, isActive: true } });
  const clash = others.find((c) => `${norm(c.name)}|${phoneKey(c.phone)}` === target);
  if (clash) {
    throw httpError(
      409,
      `Another customer '${clash.name}'${clash.phone ? ` (${clash.phone})` : ""}${clash.isActive ? "" : " (archived)"} already has this name and phone. Change the name or phone.`,
      { field: "name" }
    );
  }
}

const text = (max: number) =>
  z
    .union([z.string(), z.null()])
    .transform((v) => (typeof v === "string" && v.trim() ? v.trim().replace(/\s+/g, " ") : null))
    .refine((v) => v === null || v.length <= max, { message: `must be at most ${max} characters` });

/** Customer edit: name required; other fields optional. A field that is sent empty is
 * cleared; a field that is not sent stays as it is. Balances are never editable here. */
export const customerEditInput = z
  .object({
    name: z.string({ required_error: "Name is required", invalid_type_error: "Name is required" }).trim().min(1, "Name is required").max(200, "Name must be at most 200 characters"),
    phone: text(50).optional(),
    address: text(500).optional(),
    email: text(200)
      .refine((v) => v === null || /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v), { message: "is not a valid email address" })
      .optional(),
    panVat: text(50).optional(),
  })
  .strip();

/** Field-by-field changes for the audit log (only fields that really changed). */
export function changesOf<T extends Record<string, unknown>>(before: T, after: Partial<T>) {
  const out: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(after)) {
    if (v === undefined) continue;
    if ((before[k] ?? null) !== (v ?? null)) out[k] = { from: before[k] ?? null, to: v ?? null };
  }
  return out;
}
