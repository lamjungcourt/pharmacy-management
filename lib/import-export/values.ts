// Cell parsing for imports. Every parser returns { ok, value } or { ok: false, error }
// with a message naming the problem, so the preview can say exactly what is wrong.

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const ok = <T>(value: T): Parsed<T> => ({ ok: true, value });
const bad = <T>(error: string): Parsed<T> => ({ ok: false, error });

export const isBlank = (v: string | undefined | null) => v == null || v.trim() === "";

export function text(v: string | undefined, max: number): Parsed<string | null> {
  if (isBlank(v)) return ok(null);
  const s = v!.trim().replace(/\s+/g, " ");
  return s.length > max ? bad(`'${s.slice(0, 30)}…' is longer than ${max} characters`) : ok(s);
}

function plainNumber(v: string): string | null {
  // Thousands commas allowed (1,250.50); spaces ignored.
  const s = v.trim().replace(/\s/g, "");
  if (!/^[-+]?(\d{1,3}(,\d{3})+|\d+)(\.\d+)?$/.test(s)) return null;
  return s.replace(/,/g, "");
}

export function wholeNumber(v: string | undefined, opts: { min: number; allowBlank?: boolean; blankAs?: number }): Parsed<number | null> {
  if (isBlank(v)) return opts.allowBlank ? ok(opts.blankAs ?? null) : bad("is required");
  const s = plainNumber(v!);
  if (s === null) return bad(`'${v}' is not a number`);
  const n = Number(s);
  if (!Number.isInteger(n)) return bad(`'${v}' must be a whole number`);
  if (n < opts.min) return bad(opts.min > 0 ? `must be greater than zero` : `cannot be negative`);
  if (n > 10_000_000) return bad(`'${v}' is too large`);
  return ok(n);
}

/** Money in Rs.: ≥ 0, at most 2 decimals. */
export function money(v: string | undefined, opts: { allowBlank?: boolean; blankAs?: number } = {}): Parsed<number | null> {
  if (isBlank(v)) return opts.allowBlank ? ok(opts.blankAs ?? null) : bad("is required");
  const s = plainNumber(v!);
  if (s === null) return bad(`'${v}' is not an amount`);
  const n = Number(s);
  if (n < 0) return bad("cannot be negative");
  if (!/^[-+]?\d+(\.\d{1,2})?$/.test(s)) return bad(`'${v}' has more than 2 decimals`);
  if (n > 1_000_000_000) return bad(`'${v}' is too large`);
  return ok(n);
}

export function percent(v: string | undefined): Parsed<number | null> {
  if (isBlank(v)) return ok(null);
  const s = plainNumber(v!.replace(/%$/, ""));
  if (s === null) return bad(`'${v}' is not a percentage`);
  const n = Number(s);
  return n < 0 || n > 100 ? bad("must be between 0 and 100") : ok(n);
}

function validYmd(y: number, m: number, d: number): boolean {
  if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1) return false;
  const dim = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return d <= dim;
}

/**
 * Date as YYYY-MM-DD (preferred) or DD/MM/YYYY (day first; also with - or .).
 * Returns the normalised YYYY-MM-DD string. Anything else, or an impossible date
 * like 31/02/2027, is an error.
 */
export function dateValue(v: string | undefined, opts: { allowBlank?: boolean } = {}): Parsed<string | null> {
  if (isBlank(v)) return opts.allowBlank ? ok(null) : bad("is required");
  const s = v!.trim();
  let y: number, m: number, d: number;
  let mt = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:[ T].*)?$/.exec(s);
  if (mt) {
    y = +mt[1]; m = +mt[2]; d = +mt[3];
  } else if ((mt = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s))) {
    d = +mt[1]; m = +mt[2]; y = +mt[3];
  } else {
    return bad(`'${s}' is not a valid date (use YYYY-MM-DD or DD/MM/YYYY)`);
  }
  if (!validYmd(y, m, d)) return bad(`'${s}' is not a valid date`);
  return ok(`${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`);
}

export function yesNo(v: string | undefined, blankAs: boolean): Parsed<boolean> {
  if (isBlank(v)) return ok(blankAs);
  const s = v!.trim().toLowerCase();
  if (["yes", "y", "true", "1", "active"].includes(s)) return ok(true);
  if (["no", "n", "false", "0", "inactive"].includes(s)) return ok(false);
  return bad(`'${v}' must be Yes or No`);
}

/** Today in the server's local calendar (the same rule as the rest of the app). */
export function todayYmd(now = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/** Heading match: case-insensitive, ignoring spaces, *, punctuation. */
export function headerKey(h: string): string {
  return h.toLowerCase().replace(/[\s*._/()\-:#]/g, "");
}

export const norm = (s: string | null | undefined) => (s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
