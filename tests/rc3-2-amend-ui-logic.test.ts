// RC3.2 Phase D: pure logic behind the amendment screen (request building, validation, error wording).
import { describe, expect, it } from "vitest";
import { buildOps, describeDecision, describeError, initLines, initTerms, newAddDraft, parseCashInput, type AddDraft, type Preflight } from "@/lib/purchase-amend-ui";

const header = { subtotal: 200, discountAmount: 0, invoiceDiscount: 0, discountPercent: null, roundOff: false, roundingAmount: 0, vatAmount: 0, landedCharges: 0, totalAmount: 200, paidAmount: 0, returnedAmount: 0, dueAmount: 200 };
const line = (id: number, over: Record<string, unknown> = {}) => ({
  purchaseItemId: id, medicineId: id * 10, medicineName: `Med ${id}`, batchId: id, batchNumber: `B${id}`, expiryDate: "2028-12-31T00:00:00.000Z",
  quantity: 10, freeQuantity: 0, purchaseRate: 10, sellingRate: 12.5, mrp: null, vatRate: null, discount: 0, vat: 0, amount: 100, landedUnitCost: 10,
  batchQuantity: 10, removable: true, removableReason: null, ...over,
});
const pre = (over: Partial<Preflight> = {}): Preflight => ({
  purchaseId: 1, purchaseRef: "#1", invoiceNo: "V-1", supplierId: 5, supplierName: "S", purchaseDate: "2026-10-01", status: "COMPLETED", eligible: true, blockers: [],
  revision: "r1:x", header, invoiceTerms: { discountPercent: null, invoiceDiscount: 0, roundOff: false, landedCharges: 0 }, requiresCashConfirmation: false, requiresPassword: false,
  supplierAdvance: null, vatLock: { vatLockedThrough: null, purchaseNepalDate: "2026-10-01", locked: false }, lines: [line(1), line(2)] as never, ...over,
});
const good = (over: Partial<AddDraft> = {}): AddDraft => ({
  key: "k1", medicineId: 99, name: "New", detail: "", vatExempt: false, batches: [], batchNumber: "NB-1", expiryDate: "2029-06-30", quantity: "5", freeQuantity: "0",
  purchaseRate: "20", sellingRate: "25", mrp: "", vatPercent: "13", discount: "0", ...over,
});

describe("buildOps", () => {
  it("an untouched screen sends nothing (no line is edited by looking at it)", () => {
    const p = pre();
    const b = buildOps(p, initLines(p), [], initTerms(p));
    expect(b.changed).toBe(false);
    expect(b.ops).toEqual({ add: [], edit: [], remove: [] });
    expect(b.errors).toEqual([]);
  });

  it("sends only the fields that changed, by PurchaseItem id", () => {
    const p = pre();
    const lines = initLines(p);
    lines[0].f.quantity = "12";
    lines[0].f.mrp = "20"; // was empty
    lines[1].f.purchaseRate = "10.00"; // same number, different text: not a change
    const b = buildOps(p, lines, [], initTerms(p));
    expect(b.ops.edit).toEqual([{ purchaseItemId: 1, quantity: 12, mrp: 20 }]);
    expect(b.summary).toMatchObject({ edited: 1, added: 0, removed: 0 });
  });

  it("clearing an MRP sends null; clearing VAT % sends 0, not a stale amount", () => {
    const p = pre({ lines: [line(1, { mrp: 20, vatRate: 13 })] as never });
    const lines = initLines(p);
    lines[0].f.mrp = "";
    lines[0].f.vatPercent = "";
    expect(buildOps(p, lines, [good()], initTerms(p)).ops.edit).toEqual([{ purchaseItemId: 1, mrp: null, vatPercent: 0 }]);
  });

  it("removed lines go to `remove` and nothing else; an invoice must keep a line", () => {
    const p = pre();
    const lines = initLines(p);
    lines[1].removed = true;
    lines[1].f.quantity = "999"; // ignored: the line is being removed
    const b = buildOps(p, lines, [], initTerms(p));
    expect(b.ops.remove).toEqual([2]);
    expect(b.ops.edit).toEqual([]);
    lines[0].removed = true;
    expect(buildOps(p, lines, [], initTerms(p)).errors).toContain("An invoice must keep at least one medicine line");
    expect(buildOps(p, lines, [good()], initTerms(p)).errors).toEqual([]); // a new line keeps it valid
  });

  it("builds an added line and validates the obvious mistakes before a round trip", () => {
    const p = pre();
    const ok = buildOps(p, initLines(p), [good({ mrp: "30" })], initTerms(p));
    expect(ok.errors).toEqual([]);
    expect(ok.ops.add).toEqual([{ medicineId: 99, batchNumber: "NB-1", expiryDate: "2029-06-30", quantity: 5, freeQuantity: 0, purchaseRate: 20, sellingRate: 25, mrp: 30, vatPercent: 13 }]);
    const bad = buildOps(p, initLines(p), [good({ batchNumber: " ", expiryDate: "", quantity: "0", purchaseRate: "abc", vatPercent: "130" })], initTerms(p));
    expect(bad.errors.join("|")).toMatch(/batch number/);
    expect(bad.errors.join("|")).toMatch(/expiry/);
    expect(bad.errors.join("|")).toMatch(/quantity/);
    expect(bad.errors.join("|")).toMatch(/buying rate/);
    expect(bad.errors.join("|")).toMatch(/VAT/);
    expect(bad.rowErrors["add-k1"].length).toBeGreaterThanOrEqual(5);
  });

  it("selling rate defaults to the buying rate when left empty", () => {
    const p = pre();
    expect(buildOps(p, initLines(p), [good({ sellingRate: "" })], initTerms(p)).ops.add[0].sellingRate).toBe(20);
  });

  it("with one invoice-level discount a line cannot carry its own", () => {
    const p = pre({ invoiceTerms: { discountPercent: 10, invoiceDiscount: 20, roundOff: false, landedCharges: 0 } });
    expect(buildOps(p, initLines(p), [good({ discount: "5" })], initTerms(p)).errors.join()).toMatch(/invoice-level discount/);
    expect(buildOps(p, initLines(p), [good()], initTerms(p)).ops.add[0]).not.toHaveProperty("discount");
  });

  it("invoice terms are sent only when changed, replacing the whole discount", () => {
    const p = pre({ invoiceTerms: { discountPercent: null, invoiceDiscount: 20, roundOff: false, landedCharges: 0 } });
    const t = initTerms(p);
    expect(t).toMatchObject({ discountMode: "amount", discountValue: "20" });
    expect(buildOps(p, initLines(p), [good()], t).ops.invoice).toBeUndefined();
    expect(buildOps(p, initLines(p), [], { ...t, landedCharges: "30" }).ops.invoice).toEqual({ landedCharges: 30, roundOff: false, discountPercent: null, discountAmount: 20 });
    expect(buildOps(p, initLines(p), [], { ...t, discountMode: "percent", discountValue: "5" }).ops.invoice).toMatchObject({ discountPercent: 5, discountAmount: null });
    expect(buildOps(p, initLines(p), [], { ...t, discountMode: "none" }).ops.invoice).toMatchObject({ discountPercent: null, discountAmount: null });
    expect(buildOps(p, initLines(p), [], { ...t, landedCharges: "x" }).errors.join()).toMatch(/Landed charges/);
  });
});

describe("newAddDraft", () => {
  it("pre-fills from the latest batch and the pharmacy VAT, like the purchase form", () => {
    const d = newAddDraft({ id: 7, name: "Para", strength: "500mg", dosageForm: "Tablet", vatExempt: false, batches: [
      { id: 1, batchNumber: "OLD", expiryDate: "2027-01-01T00:00:00Z", quantity: 3, purchaseRate: 8, sellingRate: 10, mrp: 12 },
      { id: 2, batchNumber: "NEW", expiryDate: "2028-01-01T00:00:00Z", quantity: 40, purchaseRate: 9, sellingRate: 11, mrp: 13 },
    ] }, "13");
    expect(d).toMatchObject({ medicineId: 7, detail: "500mg Tablet", purchaseRate: "9", sellingRate: "11", mrp: "13", vatPercent: "13", batchNumber: "", quantity: "" });
    expect(d.batches.map((b) => b.batchNumber)).toEqual(["OLD", "NEW"]);
    expect(newAddDraft({ id: 8, name: "X", vatExempt: true }, "13").vatPercent).toBe("");
    expect(newAddDraft({ id: 9, name: "Y", vatExempt: null }, "13").vatPercent).toBe("");
  });
});

describe("describeError", () => {
  it("explains every outcome in plain language and classifies it", () => {
    expect(describeError(0, null).kind).toBe("retry");
    expect(describeError(0, null).message).toMatch(/not be applied twice/);
    expect(describeError(401, { error: "Unauthorized" }).kind).toBe("session");
    expect(describeError(402, { code: "SUBSCRIPTION_EXPIRED", error: "expired" }).kind).toBe("subscription");
    expect(describeError(409, { code: "STALE_REVISION" })).toMatchObject({ kind: "stale" });
    expect(describeError(409, { code: "IMPACT_CHANGED" }).kind).toBe("stale");
    expect(describeError(409, { code: "ACKNOWLEDGEMENT_REQUIRED", error: "Acknowledge" }).kind).toBe("ack");
    expect(describeError(403, { code: "REAUTH_FAILED", error: "Password is not correct" }).kind).toBe("auth");
    expect(describeError(429, { error: "Too many attempts" }).kind).toBe("auth");
    expect(describeError(409, { code: "CASH_DIFFERENCE_MISMATCH", error: "must be 100" }).kind).toBe("cash");
    expect(describeError(409, { code: "AMEND_CONFLICT_RETRY", error: "busy" }).kind).toBe("retry");
    expect(describeError(500, { error: "SQL internals" }).message).not.toMatch(/SQL/); // internals never shown
    for (const code of ["VAT_PERIOD_LOCKED", "SUPPLIER_ADVANCE_WOULD_APPLY", "STOCK_ALREADY_USED", "BATCH_EXPIRY_MISMATCH", "PURCHASE_HAS_RETURNS", "FOREIGN_ALLOCATIONS", "TOTAL_BELOW_PAID"]) {
      expect(describeError(409, { code, error: `msg ${code}` })).toEqual({ kind: "blocked", code, message: `msg ${code}` });
    }
    expect(describeError(400, { error: "quantity must be positive" })).toMatchObject({ kind: "validation", message: "quantity must be positive" });
    expect(describeError(403, {}).kind).toBe("blocked");
    expect(describeError(404, {}).kind).toBe("blocked");
  });
});

describe("cash input and decision wording", () => {
  it("parses only an exact signed amount", () => {
    expect(parseCashInput("250")).toBe(250);
    expect(parseCashInput(" -250.50 ")).toBe(-250.5);
    expect(parseCashInput("+100.00")).toBe(100);
    expect(parseCashInput("−75")).toBe(-75); // typographic minus
    for (const bad of ["", "abc", "1,000", "10.123", "--5", "1e3"]) expect(parseCashInput(bad)).toBeNull();
  });
  it("words batch decisions for a pharmacist", () => {
    expect(describeDecision({ field: "purchaseRate", action: "KEPT_EXISTING", batchValue: 10, lineValue: 12 })).toBe("Buying rate: batch keeps 10.00; this line records 12.00");
    expect(describeDecision({ field: "sellingRate", action: "UPDATED", batchValue: 12.5, lineValue: 13 })).toMatch(/batch updated 12.50 → 13.00/);
    expect(describeDecision({ field: "mrp", action: "SET_NEW", batchValue: null, lineValue: 20 })).toMatch(/batch had none/);
    expect(describeDecision({ field: "expiryDate", action: "UPDATED", batchValue: "2028-12-31", lineValue: "2030-01-31" })).toMatch(/Expiry/);
  });
});
