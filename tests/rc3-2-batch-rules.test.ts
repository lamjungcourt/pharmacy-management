// RC3.2 Phase C: pure batch decision rules and the retry wrapper (no database).
import { describe, expect, it } from "vitest";
import { decideExistingLineBatchUpdate, decideNewLineBatch, dayKey, sameNumber } from "@/lib/purchase-batch-rules";
import { canonical, withAmendRetry } from "@/lib/purchase-amend";

const batch = { purchaseRate: 10, sellingRate: 12, mrp: null as number | null, landedCost: 10 as number | null, expiryDate: new Date("2028-12-31T00:00:00Z") };
const line = { purchaseRate: 12, sellingRate: 15, mrp: 20 as number | null, landedCost: 12 as number | null, expiryDate: "2028-12-31" };

describe("new line vs batch", () => {
  it("creates when there is no batch", () => expect(decideNewLineBatch(null, line, "L1").action).toBe("CREATE"));
  it("rejects a different expiry day, accepts the same day", () => {
    const bad = decideNewLineBatch(batch, { ...line, expiryDate: "2029-01-01" }, "L1");
    expect(bad).toMatchObject({ action: "REJECT", reject: { code: "BATCH_EXPIRY_MISMATCH" } });
    expect(decideNewLineBatch(batch, line, "L1").action).toBe("MERGE");
  });
  it("keeps every differing shared value, fills only an unrecorded MRP, never averages", () => {
    const d = decideNewLineBatch(batch, line, "L1");
    if (d.action !== "MERGE") throw new Error("expected merge");
    const by = Object.fromEntries(d.decisions.map((x) => [x.field, x]));
    expect(by.purchaseRate).toMatchObject({ action: "KEPT_EXISTING", batchValue: 10, lineValue: 12 });
    expect(by.sellingRate.action).toBe("KEPT_EXISTING");
    expect(by.mrp).toMatchObject({ action: "SET_NEW", lineValue: 20 });
    expect(d.fillMrp).toBe(true);
    const same = decideNewLineBatch({ ...batch, mrp: 20 }, { ...line, purchaseRate: 10, sellingRate: 12, landedCost: 10 }, "L1");
    if (same.action !== "MERGE") throw new Error("expected merge");
    expect(same.decisions.every((x) => x.action === "MATCH")).toBe(true);
    expect(same.fillMrp).toBe(false);
  });
});

describe("existing line vs batch (sole owner + compare-and-swap)", () => {
  const old = { purchaseRate: 10, sellingRate: 12, mrp: null, landedCost: 10 };
  it("updates only a sole-owner batch that still holds the line's recorded value", () => {
    const d = decideExistingLineBatchUpdate(batch, true, old, { ...old, purchaseRate: 11, sellingRate: 13 }, null, "L1");
    expect(d.updates).toEqual({ purchaseRate: 11, sellingRate: 13 });
    expect(d.decisions.every((x) => x.action === "UPDATED")).toBe(true);
  });
  it("keeps the batch when it is shared", () => {
    const d = decideExistingLineBatchUpdate(batch, false, old, { ...old, purchaseRate: 11 }, null, "L1");
    expect(d.updates).toEqual({});
    expect(d.decisions[0]).toMatchObject({ action: "KEPT_EXISTING" });
  });
  it("keeps the batch when its value was changed after the purchase (CAS mismatch)", () => {
    const d = decideExistingLineBatchUpdate({ ...batch, sellingRate: 99 }, true, old, { ...old, sellingRate: 13 }, null, "L1");
    expect(d.updates).toEqual({});
    expect(d.decisions[0]).toMatchObject({ field: "sellingRate", action: "KEPT_EXISTING", batchValue: 99 });
  });
  it("expiry: sole owner may change it, a shared batch rejects", () => {
    expect(decideExistingLineBatchUpdate(batch, true, old, old, "2030-01-31", "L1").expiryUpdate).toBe("2030-01-31");
    expect(decideExistingLineBatchUpdate(batch, false, old, old, "2030-01-31", "L1").reject?.code).toBe("BATCH_SHARED_EXPIRY");
    expect(decideExistingLineBatchUpdate(batch, false, old, old, "2028-12-31", "L1").reject).toBeUndefined(); // unchanged day
  });
  it("helpers", () => {
    expect(sameNumber(null, null)).toBe(true);
    expect(sameNumber(null, 0)).toBe(false);
    expect(sameNumber(1.0000001, 1)).toBe(true);
    expect(dayKey(new Date("2028-12-31T10:00:00Z"))).toBe("2028-12-31");
  });
});

describe("canonical JSON and retry", () => {
  it("canonical is order-independent and stable", () => {
    expect(canonical({ b: 1, a: [2, { d: 1, c: null }] })).toBe(canonical({ a: [2, { c: null, d: 1 }], b: 1 }));
    expect(canonical({ a: undefined, b: 1 })).toBe(canonical({ b: 1 }));
  });
  it("retries deadlocks / serialization failures / unique races, then succeeds", async () => {
    let n = 0;
    const out = await withAmendRetry(async () => {
      n++;
      if (n === 1) throw Object.assign(new Error("tx"), { code: "P2034" });
      if (n === 2) throw new Error("deadlock detected");
      return "ok";
    });
    expect([out, n]).toEqual(["ok", 3]);
  });
  it("gives a clear 409 after the last attempt and never retries real errors", async () => {
    let n = 0;
    await expect(withAmendRetry(async () => { n++; throw Object.assign(new Error("x"), { code: "P2034" }); })).rejects.toMatchObject({ status: 409 });
    expect(n).toBe(3);
    let m = 0;
    await expect(withAmendRetry(async () => { m++; throw new Error("business rule"); })).rejects.toThrow("business rule");
    expect(m).toBe(1);
  });
});
