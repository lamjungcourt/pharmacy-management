// The one place the app asks "what time is it?" for subscription logic.
//
// * now()       — server clock, used to evaluate status on each request.
// * dbNow(tx)   — database clock (transaction time), used for every timestamp that is
//                 SAVED: trial start/end, extensions. Inside a transaction this is the
//                 transaction's start time, so all rows written together agree.
// * Tests only: setTestClock(date) replaces BOTH clocks with a fixed time. It refuses
//   to work outside NODE_ENV=test, so production can never run on a fake clock.

type Raw = { $queryRaw: <T = unknown>(query: TemplateStringsArray, ...values: unknown[]) => Promise<T> };

const g = globalThis as unknown as { __pmsFakeClock?: number | null };

export function now(): Date {
  return g.__pmsFakeClock != null ? new Date(g.__pmsFakeClock) : new Date();
}

export async function dbNow(client: Raw): Promise<Date> {
  if (g.__pmsFakeClock != null) return new Date(g.__pmsFakeClock);
  const rows = await client.$queryRaw<{ now: Date }[]>`SELECT now() AS now`;
  return new Date(rows[0].now);
}

export function setTestClock(at: Date | string | null): void {
  if (process.env.NODE_ENV !== "test") throw new Error("The test clock can only be used in automated tests");
  g.__pmsFakeClock = at == null ? null : new Date(at).getTime();
}

export function advanceTestClock(ms: number): void {
  if (process.env.NODE_ENV !== "test") throw new Error("The test clock can only be used in automated tests");
  if (g.__pmsFakeClock == null) throw new Error("Set the test clock first");
  g.__pmsFakeClock += ms;
}

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
