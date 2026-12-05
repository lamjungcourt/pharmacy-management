import { randomUUID } from "node:crypto";
import { createSessionToken } from "@/lib/session";
import { lockSupplier, rebalanceSupplier } from "@/lib/supplier-ledger";
import { testDb as db, testPharmacy } from "./db";
import { sessionCookie } from "./session";

let userSeq = 0;

type TestRole = "ADMIN" | "PHARMACY_ADMIN" | "CASHIER" | "SUPER_ADMIN";

/** "ADMIN" = PHARMACY_ADMIN (name kept for the older tests). SUPER_ADMIN gets no pharmacy. */
export async function makeUser(role: TestRole = "ADMIN", pharmacyId: number | null = testPharmacy.id, extra: Record<string, unknown> = {}) {
  userSeq++;
  const r = role === "ADMIN" ? "PHARMACY_ADMIN" : role;
  return db.user.create({
    data: { pharmacyId: r === "SUPER_ADMIN" ? null : pharmacyId, name: `${role} ${userSeq}`, username: `${role.toLowerCase().replace("_", "")}${userSeq}`, passwordHash: "x", role: r, ...extra },
  });
}

/** Sign in as this user (cookie carries the user's current token version). */
export async function loginAs(user: { id: number }) {
  const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
  sessionCookie.token = await createSessionToken({ id: u.id, name: u.name, username: u.username, role: u.role, tv: u.tokenVersion });
}

export async function asAdmin() {
  const u = await makeUser("ADMIN");
  await loginAs(u);
  return u;
}

export async function asCashier() {
  const u = await makeUser("CASHIER");
  await loginAs(u);
  return u;
}

export const key = () => randomUUID();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Handler = (req: Request, ctx: any) => Promise<Response>;

/** Call a Next.js route handler directly (no middleware) and parse the response. */
export async function call(
  handler: Handler | (() => Promise<Response>),
  opts: { url?: string; method?: string; body?: unknown; params?: Record<string, string>; contentType?: string | null } = {}
) {
  const method = opts.method ?? (opts.body !== undefined ? "POST" : "GET");
  const headers: Record<string, string> = {};
  if (opts.contentType !== null) headers["content-type"] = opts.contentType ?? "application/json";
  const req = new Request(`http://localhost${opts.url ?? "/"}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body),
  });
  const res = await (handler as Handler)(req, { params: Promise.resolve(opts.params ?? {}) });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* CSV or empty */
  }
  return { status: res.status, body, headers: res.headers };
}

export async function makeSupplier(data: { name?: string; openingBalance?: number; isActive?: boolean; pharmacyId?: number } = {}) {
  const s = await db.supplier.create({
    data: { pharmacyId: data.pharmacyId ?? testPharmacy.id, name: data.name ?? `Supplier ${++userSeq}`, openingBalance: data.openingBalance ?? 0, isActive: data.isActive ?? true },
  });
  await rebalance(s.id);
  return s;
}

export async function rebalance(supplierId: number) {
  await db.$transaction(async (tx) => {
    await lockSupplier(tx, supplierId);
    await rebalanceSupplier(tx, supplierId);
  });
}

/** Insert a bare purchase row (no stock lines) and rebalance — for payment/ledger tests. */
export async function seedPurchase(supplierId: number, total: number, date = new Date("2026-10-01"), invoiceNo?: string) {
  const { pharmacyId } = await db.supplier.findUniqueOrThrow({ where: { id: supplierId }, select: { pharmacyId: true } });
  const p = await db.purchase.create({
    data: { pharmacyId, supplierId, totalAmount: total, subtotal: total, purchaseDate: date, invoiceNo, paymentType: "CREDIT" },
  });
  await rebalance(supplierId);
  return p;
}

export async function supplierRow(id: number) {
  return db.supplier.findUniqueOrThrow({ where: { id } });
}

export async function purchaseRow(id: number) {
  return db.purchase.findUniqueOrThrow({ where: { id } });
}

let medSeq = 0;
export async function makeMedicine(name = "Paracetamol", pharmacyId = testPharmacy.id) {
  medSeq++;
  return db.medicine.create({ data: { pharmacyId, name: `${name} ${medSeq}`, sku: `SKU-${medSeq}-${Date.now()}` } });
}
