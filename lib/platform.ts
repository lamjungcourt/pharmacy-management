// Platform (Super Admin) helpers. Only pharmacy METADATA and user ACCOUNTS — never
// business data (medicines, stock, purchases, suppliers, sales, customers...).
import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { optionalText } from "./validation/common";
import { z } from "zod";
import { parseOrThrow } from "./validation/common";

export const PHARMACY_PUBLIC_SELECT = {
  id: true,
  code: true,
  name: true,
  address: true,
  phone: true,
  email: true,
  panVat: true,
  regNo: true,
  status: true,
  suspendedAt: true,
  suspendReason: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PharmacySelect;

const profile = z.object({
  name: z.string({ required_error: "Pharmacy name is required" }).trim().min(1, "Pharmacy name is required").max(200),
  address: optionalText(300),
  phone: optionalText(50),
  email: optionalText(200),
  panVat: optionalText(50),
  regNo: optionalText(100),
});
export const parsePharmacyProfile = (b: unknown) => parseOrThrow(profile, b);
export const parsePharmacyProfilePatch = (b: unknown) => parseOrThrow(profile.partial(), b);

export function reasonFrom(b: unknown): string {
  const r = typeof (b as { reason?: unknown })?.reason === "string" ? (b as { reason: string }).reason.trim() : "";
  if (r.length < 3) throw httpError(400, "A reason is required");
  return r.slice(0, 500);
}

/** Next free PH-0001 style code. */
export async function nextPharmacyCode(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<{ n: number | null }[]>`SELECT MAX(substring("code" FROM '^PH-([0-9]+)$')::int) AS n FROM "Pharmacy"`;
  return `PH-${String((rows[0]?.n ?? 0) + 1).padStart(4, "0")}`;
}
