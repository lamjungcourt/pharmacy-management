import { describe, expect, it } from "vitest";
import { planAllocations, type FifoCredit, type FifoDebit } from "@/lib/supplier-ledger";

const d = (purchaseId: number | null, day: number, outstanding: number): FifoDebit => ({
  purchaseId,
  date: new Date(Date.UTC(2026, 9, day)),
  id: purchaseId ?? 0,
  outstanding,
});
const pay = (id: number, day: number, available: number, targetPurchaseId: number | null = null): FifoCredit => ({
  kind: "payment",
  id,
  date: new Date(Date.UTC(2026, 9, day)),
  available,
  targetPurchaseId,
});

describe("planAllocations (pure FIFO)", () => {
  it("settles the oldest purchase first", () => {
    const plan = planAllocations([d(2, 5, 5000), d(1, 1, 3000)], [pay(10, 6, 6000)]);
    expect(plan).toEqual([
      { kind: "payment", creditId: 10, purchaseId: 1, amount: 3000 },
      { kind: "payment", creditId: 10, purchaseId: 2, amount: 3000 },
    ]);
  });

  it("settles the opening balance before any purchase", () => {
    const plan = planAllocations([d(1, 1, 3000), d(null, 9, 1000)], [pay(10, 6, 2000)]);
    expect(plan[0]).toEqual({ kind: "payment", creditId: 10, purchaseId: null, amount: 1000 });
    expect(plan[1]).toEqual({ kind: "payment", creditId: 10, purchaseId: 1, amount: 1000 });
  });

  it("never lets a payment jump the queue: a target on a payment is ignored (strict FIFO)", () => {
    // Older purchase 1 is still open; a payment "aimed" at newer purchase 2 settles 1 first.
    const plan = planAllocations([d(1, 1, 3000), d(2, 5, 5000)], [pay(9, 6, 4000, 2)]);
    expect(plan).toEqual([
      { kind: "payment", creditId: 9, purchaseId: 1, amount: 3000 },
      { kind: "payment", creditId: 9, purchaseId: 2, amount: 1000 },
    ]);
  });

  it("uses the older credit (advance) before a newer payment", () => {
    const plan = planAllocations([d(5, 10, 5000)], [pay(1, 1, 3000), pay(2, 10, 5000)]);
    expect(plan).toEqual([
      { kind: "payment", creditId: 1, purchaseId: 5, amount: 3000 },
      { kind: "payment", creditId: 2, purchaseId: 5, amount: 2000 },
    ]);
  });

  it("lets a return claim its own purchase ahead of an earlier payment aimed at it", () => {
    const ret: FifoCredit = { kind: "return", id: 7, date: new Date(Date.UTC(2026, 9, 9)), available: 300, targetPurchaseId: 5 };
    const plan = planAllocations([d(5, 1, 1000)], [pay(1, 1, 1000, 5), ret]);
    expect(plan).toEqual([
      { kind: "return", creditId: 7, purchaseId: 5, amount: 300 },
      { kind: "payment", creditId: 1, purchaseId: 5, amount: 700 },
    ]);
  });

  it("leaves excess unallocated (supplier advance)", () => {
    const plan = planAllocations([d(1, 1, 7_000_000)], [pay(1, 2, 10_000_000)]);
    expect(plan).toEqual([{ kind: "payment", creditId: 1, purchaseId: 1, amount: 7_000_000 }]);
  });

  it("applies an existing advance to a new purchase", () => {
    // Advance 30,000 then a 50,000 purchase -> 30,000 applied, 20,000 outstanding.
    const plan = planAllocations([d(9, 20, 5_000_000)], [pay(1, 2, 3_000_000)]);
    expect(plan).toEqual([{ kind: "payment", creditId: 1, purchaseId: 9, amount: 3_000_000 }]);
  });

  it("handles exact and partial fills across many credits", () => {
    const plan = planAllocations([d(1, 1, 100), d(2, 2, 100)], [pay(1, 3, 50), pay(2, 4, 50), pay(3, 5, 100)]);
    const total = (pid: number) => plan.filter((a) => a.purchaseId === pid).reduce((s, a) => s + a.amount, 0);
    expect(total(1)).toBe(100);
    expect(total(2)).toBe(100);
    expect(plan.find((a) => a.creditId === 3)).toEqual({ kind: "payment", creditId: 3, purchaseId: 2, amount: 100 });
  });

  it("ignores fully settled debits and empty credits", () => {
    expect(planAllocations([d(1, 1, 0)], [pay(1, 1, 500)])).toEqual([]);
    expect(planAllocations([d(1, 1, 500)], [pay(1, 1, 0)])).toEqual([]);
  });
});
