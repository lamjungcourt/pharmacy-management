import { describe, expect, it } from "vitest";
import { moneyEquals, parseAmount, round2, sumRs, toPaisa } from "@/lib/money";

describe("money helpers", () => {
  it("converts to paisa without float drift", () => {
    expect(toPaisa(0.1 + 0.2)).toBe(30);
    expect(toPaisa(1.005)).toBe(101);
    expect(toPaisa(70000)).toBe(7_000_000);
    expect(round2(0.1 + 0.2)).toBe(0.3);
    expect(sumRs([0.1, 0.2, 0.3])).toBe(0.6);
    expect(moneyEquals(0.1 + 0.2, 0.3)).toBe(true);
  });

  it("accepts valid amounts", () => {
    expect(parseAmount(20000)).toBe(20000);
    expect(parseAmount("20000.50")).toBe(20000.5);
    expect(parseAmount(" 15 ")).toBe(15);
    expect(parseAmount(0, "Paid", { allowZero: true })).toBe(0);
  });

  it.each([
    [0, "greater than zero"],
    [-5, "cannot be negative"],
    [Number.NaN, "finite"],
    [Number.POSITIVE_INFINITY, "finite"],
    ["Infinity", "must be a number"],
    ["1e5", "must be a number"],
    ["12abc", "must be a number"],
    ["", "must be a number"],
    [null, "must be a number"],
    [undefined, "must be a number"],
    [{}, "must be a number"],
    [10.123, "2 decimal places"],
    ["10.123", "2 decimal places"],
    [2_000_000_000, "too large"],
  ])("rejects %s", (value, msg) => {
    expect(() => parseAmount(value)).toThrow(msg);
    try {
      parseAmount(value);
    } catch (e) {
      expect((e as { status?: number }).status).toBe(400);
    }
  });
});
