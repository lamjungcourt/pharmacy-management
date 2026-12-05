import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { z } from "zod";
import { optionalText, parseOrThrow } from "@/lib/validation/common";
import { recordSaleReturn } from "@/lib/sales-money";
import { canSeeCost, redactSaleItemForRole } from "@/lib/authz";

export async function GET() {
  try {
  const session = await requireTenant({ perm: ["returns", "view"] });
  const db = session.db;
  const admin = canSeeCost(session);
  const returns = await db.return.findMany({
    include: {
      sale: { select: { invoiceNo: true } },
      items: { include: { saleItem: { include: { medicine: true, batch: true } } } },
    },
    orderBy: { id: "desc" },
    take: 200,
  });
  // Sale return lines carry the original sale item, which includes purchaseRate
  // (cost). Strip it for a Cashier session the same way sales history does.
  const safe = admin
    ? returns
    : returns.map((r) => ({
        ...r,
        items: r.items.map((it) => ({ ...it, saleItem: redactSaleItemForRole(it.saleItem as any, admin) })),
      }));
  return NextResponse.json(safe);
  } catch (e) {
    return apiError(e);
  }
}

const returnInput = z.object({
  invoiceNo: z.string({ required_error: "invoiceNo is required" }).trim().min(1, "invoiceNo is required").max(100),
  items: z
    .array(z.object({ saleItemId: z.coerce.number().int().positive(), quantity: z.coerce.number() }), { required_error: "Add at least one item to return" })
    .min(1, "Add at least one item to return")
    .max(500),
  reason: optionalText(500),
  refundMethod: z.union([z.enum(["CASH", "CARD", "BANK", "WALLET"]), z.null(), z.undefined(), z.literal("")]).transform((v) => (v ? v : null)),
  idempotencyKey: z.union([z.string().trim().min(8).max(100), z.null(), z.undefined()]).transform((v) => v ?? null),
});

// Sale return. Valued at the bill's net rate (discount and VAT share), never more than
// what is left to return; on a credit sale it first reduces what that invoice still
// owes, the rest is refunded (cash refund recorded and audited). See lib/sales-money.ts.
export async function POST(req: Request) {
  try {
    const session = await requireTenant({ perm: ["returns", "add"] });
    const db = session.db;
    requireJson(req);
    const b = parseOrThrow(returnInput, await readJson(req));
    const out = await db.$transaction((tx) =>
      recordSaleReturn(tx, { id: session.id, username: session.username, role: session.role, pharmacyId: session.pharmacyId }, { ...b, request: req })
    );
    const result = await db.return.findUniqueOrThrow({
      where: { id: out.ret.id },
      include: { sale: { select: { invoiceNo: true, customerId: true } }, items: { include: { saleItem: { include: { medicine: true } } } } },
    });
    const admin = canSeeCost(session);
    const safeResult = admin
      ? result
      : { ...result, items: result.items.map((it) => ({ ...it, saleItem: redactSaleItemForRole(it.saleItem as any, admin) })) };
    return NextResponse.json({ ...safeResult, replayed: out.replayed }, { status: out.replayed ? 200 : 201 });
  } catch (e) {
    return apiError(e);
  }
}
