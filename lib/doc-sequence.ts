// Per-pharmacy document numbers. Call inside the transaction that creates the document:
// the sequence row stays locked until that transaction ends, so two documents can never
// get the same number, and a rolled-back document does not consume a number.
import type { Prisma } from "@prisma/client";

type Tx = Prisma.TransactionClient;

export type DocType = "INV" | "SPR" | "PRN" | "MED" | "RET" | "CPR";

/** Returns the next number (1, 2, 3, ...) of this pharmacy's series. */
export async function nextDocNumber(tx: Tx, pharmacyId: number, type: DocType): Promise<number> {
  if (!Number.isInteger(pharmacyId) || pharmacyId <= 0) throw new Error("nextDocNumber: invalid pharmacyId");
  const rows = await tx.$queryRaw<{ n: number }[]>`
    INSERT INTO "DocumentSequence" ("pharmacyId", "type", "next") VALUES (${pharmacyId}, ${type}, 2)
    ON CONFLICT ("pharmacyId", "type") DO UPDATE SET "next" = "DocumentSequence"."next" + 1
    RETURNING "next" - 1 AS n`;
  return Number(rows[0].n);
}

export const formatInvoiceNo = (n: number) => `INV-${String(n).padStart(5, "0")}`;
export const formatReturnNo = (n: number) => `RET-${String(n).padStart(5, "0")}`;
export const formatCustomerReceiptNo = (n: number) => `CPR-${String(n).padStart(5, "0")}`;
export const formatSku = (n: number) => `MED-${String(n).padStart(5, "0")}`;
