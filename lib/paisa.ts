// Pure paisa helpers with no server imports, so client pages can run the exact same
// arithmetic as the server (lib/vat.ts, lib/pricing.ts). lib/money.ts re-exports them.

/** Rs -> integer paisa. Uses 15 significant digits first so 1.005*100 (=100.4999...) rounds correctly. */
export function toPaisa(rs: number): number {
  return Math.round(Number((rs * 100).toPrecision(15)));
}

/** integer paisa -> Rs (exact for 2 decimals). */
export function fromPaisa(paisa: number): number {
  return paisa / 100;
}
