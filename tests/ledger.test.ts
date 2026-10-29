import { describe, expect, it } from "vitest";
import { asAdmin, call, key, makeSupplier, seedPurchase } from "./helpers";
import * as ledger from "@/app/api/suppliers/[id]/ledger/route";
import * as payments from "@/app/api/suppliers/[id]/payments/route";
import * as voidRoute from "@/app/api/supplier-payments/[id]/void/route";

const pay = (supplierId: number, amount: number, paidDate: string) =>
  call(payments.POST, { params: { id: String(supplierId) }, body: { amount, paidDate, method: "CASH", idempotencyKey: key() } });

async function exampleSupplier() {
  const s = await makeSupplier({ name: "ABC Pharma" });
  const p = await seedPurchase(s.id, 100_000, new Date("2026-10-01"), "PUR-001");
  await call(payments.POST, {
    params: { id: String(s.id) },
    body: { amount: 30_000, paidDate: "2026-10-02", method: "CASH", idempotencyKey: key() },
  });
  await pay(s.id, 20_000, "2026-10-05");
  return { s, p };
}

describe("supplier ledger", () => {
  it("shows the chronological ledger with running balance", async () => {
    await asAdmin();
    const { s } = await exampleSupplier();
    const r = await call(ledger.GET, { url: `/api/suppliers/${s.id}/ledger`, params: { id: String(s.id) } });
    expect(r.status).toBe(200);
    expect(r.body.entries.map((e: any) => [e.date.slice(0, 10), e.type, e.reference, e.debit, e.credit, e.balance])).toEqual([
      ["2026-10-01", "PURCHASE", "PUR-001", 100_000, 0, 100_000],
      ["2026-10-02", "PAYMENT", "SPR-000001", 0, 30_000, 70_000],
      ["2026-10-05", "PAYMENT", "SPR-000002", 0, 20_000, 50_000],
    ]);
    expect(r.body).toMatchObject({ closingBalance: 50_000, payable: 50_000, advance: 0, broughtForward: 0 });
  });

  it("brings earlier entries forward when a period is selected", async () => {
    await asAdmin();
    const { s } = await exampleSupplier();
    const r = await call(ledger.GET, { url: `/api/suppliers/${s.id}/ledger?from=2026-10-02&to=2026-10-04`, params: { id: String(s.id) } });
    expect(r.body.broughtForward).toBe(100_000);
    expect(r.body.entries).toHaveLength(1);
    expect(r.body.entries[0]).toMatchObject({ type: "PAYMENT", credit: 30_000, balance: 70_000 });
    expect(r.body.closingBalance).toBe(70_000);
  });

  it("includes the opening balance first and voids as reversing entries", async () => {
    await asAdmin();
    const s = await makeSupplier({ openingBalance: 5_000 });
    await seedPurchase(s.id, 1_000, new Date("2026-10-01"));
    const p = await pay(s.id, 2_000, "2026-10-03");
    await call(voidRoute.POST, { params: { id: String(p.body.payment.id) }, body: { reason: "Wrong supplier" } });
    const r = await call(ledger.GET, { url: `/api/suppliers/${s.id}/ledger`, params: { id: String(s.id) } });
    expect(r.body.entries.map((e: any) => [e.type, e.debit, e.credit, e.balance])).toEqual([
      ["OPENING", 5_000, 0, 5_000],
      ["PURCHASE", 1_000, 0, 6_000],
      ["PAYMENT", 0, 2_000, 4_000],
      ["PAYMENT_VOID", 2_000, 0, 6_000],
    ]);
    expect(r.body.entries[3].description).toContain("Wrong supplier");
  });

  it("exports the same figures as CSV", async () => {
    await asAdmin();
    const { s } = await exampleSupplier();
    const r = await call(ledger.GET, { url: `/api/suppliers/${s.id}/ledger?format=csv`, params: { id: String(s.id) } });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/csv");
    const lines = (r.body as string).trim().split("\n");
    expect(lines[0]).toContain("Balance");
    expect(lines[1]).toContain("2026-10-01,PURCHASE,PUR-001");
    expect(lines[1]).toContain("100000.00,0.00,100000.00");
    expect(lines[3]).toContain("0.00,20000.00,50000.00");
    expect(lines[4]).toContain("CLOSING");
    expect(lines[4]).toContain("50000.00");
  });

  it("validates the date range", async () => {
    await asAdmin();
    const s = await makeSupplier();
    const r = await call(ledger.GET, { url: `/api/suppliers/${s.id}/ledger?from=01-10-2026`, params: { id: String(s.id) } });
    expect(r.status).toBe(400);
  });
});
