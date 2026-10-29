// Money helpers for supplier/purchase accounting.
//
// Amounts are still stored as Float (approved decision D6), so every calculation
// that decides a balance is done in integer paisa (1 Rs = 100 paisa) and every
// value written back is rounded to 2 decimals. Comparisons use paisa equality,
// never raw float equality.

import { httpError } from "./api-error";

/** Rs -> integer paisa. Uses 15 significant digits first so 1.005*100 (=100.4999...) rounds correctly. */
export function toPaisa(rs: number): number {
  return Math.round(Number((rs * 100).toPrecision(15)));
}

/** integer paisa -> Rs (exact for 2 decimals). */
export function fromPaisa(paisa: number): number {
  return paisa / 100;
}

/** Round a Rs amount to 2 decimals. */
export function round2(rs: number): number {
  return fromPaisa(toPaisa(rs));
}

/** Sum Rs amounts without accumulating float drift. */
export function sumRs(values: number[]): number {
  return fromPaisa(values.reduce((s, v) => s + toPaisa(v), 0));
}

/** Tolerance used when comparing stored float amounts (half a paisa). */
export const MONEY_EPSILON = 0.005;

export function moneyEquals(a: number, b: number): boolean {
  return toPaisa(a) === toPaisa(b);
}

export const MAX_AMOUNT = 1_000_000_000; // Rs. 100 crore — far above any single pharmacy transaction

/**
 * Strictly parse a user-entered amount. Accepts a number or a numeric string with at
 * most 2 decimals. Rejects NaN, Infinity, exponent notation, negatives, more than 2
 * decimals and anything above MAX_AMOUNT. Throws a 400 error naming the field.
 */
export function parseAmount(
  value: unknown,
  field = "Amount",
  opts: { allowZero?: boolean; max?: number } = {}
): number {
  const max = opts.max ?? MAX_AMOUNT;
  let n: number;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && /^\s*\d+(\.\d+)?\s*$/.test(value)) {
    n = Number(value);
  } else {
    throw httpError(400, `${field} must be a number`);
  }
  if (!Number.isFinite(n)) throw httpError(400, `${field} must be a finite number`);
  if (n < 0) throw httpError(400, `${field} cannot be negative`);
  if (n === 0 && !opts.allowZero) throw httpError(400, `${field} must be greater than zero`);
  if (Math.abs(n * 100 - Math.round(n * 100)) > 1e-6) throw httpError(400, `${field} can have at most 2 decimal places`);
  if (n > max) throw httpError(400, `${field} is too large`);
  return round2(n);
}

/** Display helper used by server-generated text (CSV, error messages). */
export function formatRs(rs: number): string {
  return `Rs. ${round2(rs).toFixed(2)}`;
}
