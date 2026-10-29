import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireTenant } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { purchaseCreateInput } from "@/lib/validation/purchase";
import { checkPurchaseInput, createPurchaseInTx, purchaseResult } from "@/lib/purchase-create";
import { fromPaisa, toPaisa } from "@/lib/money";

export async function GET(req: Request) {
  try {
    const { db } = await requireTenant({ perm: ["purchases", "view"] });
    const { searchParams } = new URL(req.url);
    const q = searchParams.get("q") ?? "";
    const supplierId = searchParams.get("supplierId");
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    const status = searchParams.get("status");
    const outstandingOnly = searchParams.get("outstanding") === "1";
    const purchases = await db.purchase.findMany({
      where: {
        AND: [
          supplierId ? { supplierId: Number(supplierId) } : {},
          from ? { purchaseDate: { gte: new Date(from) } } : {},
          to ? { purchaseDate: { lte: new Date(to + "T23:59:59") } } : {},
          status === "PENDING" || status === "COMPLETED" || status === "CANCELLED" ? { status } : {},
          outstandingOnly ? { status: { not: "CANCELLED" as const } } : {},
          q
            ? {
                OR: [
                  { invoiceNo: { contains: q, mode: "insensitive" } },
                  { supplier: { name: { contains: q, mode: "insensitive" } } },
                  { items: { some: { medicine: { name: { contains: q, mode: "insensitive" } } } } },
                ],
              }
            : {},
        ],
      },
      include: { supplier: true, items: { include: { medicine: true, batch: true } } },
      orderBy: { id: "desc" },
      take: 200,
    });
    const rows = purchases.map((p) => ({
      ...p,
      dueAmount: fromPaisa(Math.max(0, toPaisa(p.totalAmount) - toPaisa(p.paidAmount) - toPaisa(p.returnedAmount))),
    }));
    return NextResponse.json(outstandingOnly ? rows.filter((p) => p.dueAmount > 0) : rows);
  } catch (e) {
    return apiError(e);
  }
}

// Purchase creation (shared with "add medicine with stock"): see lib/purchase-create.ts.
// Any existing supplier advance is applied to the new purchase automatically (FIFO).
export async function POST(req: Request) {
  try {
    const session = await requireTenant({ perm: ["purchases", "add"] });
    const db = session.db;
    requireJson(req);
    const b = parseOrThrow(purchaseCreateInput, await readJson(req));
    const checked = checkPurchaseInput(b); // validates amounts before any write
    const result = await db.$transaction((tx: Prisma.TransactionClient) => createPurchaseInTx(tx, session.id, session.pharmacyId, b, checked), { timeout: 30_000 });
    return NextResponse.json(await purchaseResult(db, result.purchaseId, result.replayed), { status: result.replayed ? 200 : 201 });
  } catch (e) {
    return apiError(e);
  }
}
