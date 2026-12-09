// VAT period lock (RC3.2, Option A).
//
// Pharmacy.vatLockedThrough is a plain calendar DATE (Nepal calendar). NULL = no lock.
// A purchase is "in a locked period" when the NEPAL calendar date of its purchaseDate is on
// or before the lock date. Nepal is UTC+05:45 with no daylight saving, so a purchase saved
// at 2026-11-30 23:00 Nepal time is November's even though it is already 17:15 UTC.
//
// What the lock protects (enforced by the callers listed here, all through assertPurchaseDateOpen):
//   - financial PUT edits, purchase void, the new amendment API
//   - new purchases / draft finalisation / "add medicine with stock" / imports (createPurchaseInTx)
//   - changing the vendor invoice number
// Text-only edits (notes, attached scan, credit due date) stay allowed: they are not part of
// the filed VAT record.
import type { Prisma, PrismaClient } from "@prisma/client";
import { httpError } from "./api-error";
import { now } from "./clock";

type Client = PrismaClient | Prisma.TransactionClient;

const NEPAL_OFFSET_MS = (5 * 60 + 45) * 60_000;

/** The Nepal calendar date (YYYY-MM-DD) of an instant. */
export function nepalDateString(d: Date): string {
  if (!(d instanceof Date) || Number.isNaN(d.getTime())) throw new Error("nepalDateString: invalid date");
  return new Date(d.getTime() + NEPAL_OFFSET_MS).toISOString().slice(0, 10);
}

export function nepalToday(): string {
  return nepalDateString(now());
}

export const isDateString = (v: unknown): v is string => {
  if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
  const d = new Date(`${v}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v;
};

/** True when `purchaseDate` falls on or before the lock date (both as Nepal calendar dates). */
export function isInLockedPeriod(lock: string | null, purchaseDate: Date): boolean {
  return lock != null && nepalDateString(purchaseDate) <= lock;
}

/**
 * Read the lock. Inside a transaction pass `share: true` to take a row share lock on the
 * pharmacy, so an admin changing the lock waits for in-flight purchase writes and a purchase
 * write that starts after the change sees the new date (no race around the boundary).
 */
export async function getVatLock(client: Client, pharmacyId: number, opts: { share?: boolean } = {}): Promise<string | null> {
  const rows = opts.share
    ? await client.$queryRaw<{ d: string | null }[]>`SELECT "vatLockedThrough"::text AS d FROM "Pharmacy" WHERE "id" = ${pharmacyId} FOR SHARE`
    : await client.$queryRaw<{ d: string | null }[]>`SELECT "vatLockedThrough"::text AS d FROM "Pharmacy" WHERE "id" = ${pharmacyId}`;
  return rows[0]?.d ?? null;
}

export const VAT_LOCK_CODE = "VAT_PERIOD_LOCKED";

export function vatLockError(lock: string, what: string) {
  return httpError(409, `${what} is not allowed: this purchase falls in a VAT period that is locked through ${lock}. An administrator must reopen the VAT period first.`, {
    code: VAT_LOCK_CODE,
    vatLockedThrough: lock,
  });
}

/** Throw a 409 VAT_PERIOD_LOCKED when `purchaseDate` is inside the locked period. Call INSIDE the transaction. */
export async function assertPurchaseDateOpen(tx: Client, pharmacyId: number, purchaseDate: Date, what: string): Promise<void> {
  const lock = await getVatLock(tx, pharmacyId, { share: true });
  if (isInLockedPeriod(lock, purchaseDate)) throw vatLockError(lock!, what);
}
