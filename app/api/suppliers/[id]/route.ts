import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow, amountOrZero } from "@/lib/validation/common";
import { supplierFields } from "@/lib/validation/supplier";
import { paymentInclude } from "@/lib/supplier-payments";
import { getSupplierSummary, lockSupplier, rebalanceSupplier, supplierHasTransactions } from "@/lib/supplier-ledger";
import { moneyEquals } from "@/lib/money";
import { audit } from "@/lib/audit";
import { assertSupplierNameFree, changesOf } from "@/lib/party-edit";
import type { Prisma } from "@prisma/client";

function supplierIdFrom(id: string) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid supplier");
  return n;
}

// Full Supplier profile: info + every purchase from this supplier (each with its
// medicines/batches), payments, returns and open purchases. Admin only (also enforced
// by middleware.ts) — this is what keeps purchaseRate/totalAmount away from a Cashier.
// The summary always covers the supplier's whole history; the filters below only
// narrow the purchase list.
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ perm: ["suppliers", "view"] });
    const supplierId = supplierIdFrom((await params).id);
    const { searchParams } = new URL(req.url);
    const medicineId = searchParams.get("medicineId");
    const from = searchParams.get("from");
    const to = searchParams.get("to");
    const invoiceNo = searchParams.get("invoiceNo");

    const supplier = await db.supplier.findUnique({ where: { id: supplierId } });
    if (!supplier) throw httpError(404, "Supplier not found");

    const purchases = await db.purchase.findMany({
      where: {
        supplierId,
        purchaseDate: { gte: from ? new Date(from) : undefined, lte: to ? new Date(to + "T23:59:59") : undefined },
        invoiceNo: invoiceNo ? { contains: invoiceNo, mode: "insensitive" } : undefined,
        items: medicineId ? { some: { medicineId: Number(medicineId) } } : undefined,
      },
      include: { items: { include: { medicine: true, batch: true } } },
      orderBy: { id: "desc" },
    });

    const [payments, returns, openPurchases, summary, hasTransactions] = await Promise.all([
      db.supplierPayment.findMany({
        where: { supplierId },
        include: paymentInclude,
        orderBy: [{ paidDate: "desc" }, { id: "desc" }],
        take: 200,
      }),
      db.purchaseReturn.findMany({
        where: { supplierId },
        include: { purchase: { select: { id: true, invoiceNo: true } }, createdBy: { select: { name: true } } },
        orderBy: { id: "desc" },
        take: 200,
      }),
      db.purchase.findMany({
        where: { supplierId, status: { not: "CANCELLED" } },
        select: { id: true, invoiceNo: true, purchaseDate: true, totalAmount: true, paidAmount: true, returnedAmount: true, creditDueDate: true },
        orderBy: [{ purchaseDate: "asc" }, { id: "asc" }],
      }),
      getSupplierSummary(db, supplierId),
      supplierHasTransactions(db, supplierId),
    ]);

    return NextResponse.json({
      supplier,
      purchases,
      payments,
      returns,
      openPurchases: openPurchases
        .map((p) => ({ ...p, outstanding: Math.round((p.totalAmount - p.paidAmount - p.returnedAmount) * 100) / 100 }))
        .filter((p) => p.outstanding > 0),
      summary,
      openingBalanceEditable: !hasTransactions,
    });
  } catch (e) {
    return apiError(e);
  }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["suppliers", "edit"] });
    const { db, pharmacyId } = session;
    requireJson(req);
    const supplierId = supplierIdFrom((await params).id);
    const raw = await readJson<Record<string, unknown>>(req);
    const b = parseOrThrow(supplierFields, raw);
    const supplier = await db.$transaction(async (tx) => {
      await lockSupplier(tx, supplierId);
      const current = await tx.supplier.findUniqueOrThrow({ where: { id: supplierId } });
      let openingBalance: number | undefined;
      if (raw.openingBalance !== undefined) {
        const next = parseOrThrow(amountOrZero("openingBalance"), raw.openingBalance);
        if (!moneyEquals(next, current.openingBalance)) {
          if (await supplierHasTransactions(tx, supplierId)) {
            throw httpError(409, "Opening balance can't be changed once the supplier has purchases, payments or returns");
          }
          openingBalance = next;
        }
      }
      // Same rule as Import: no two suppliers with the same name in one pharmacy.
      const name = b.name.replace(/\s+/g, " ");
      if (name !== current.name) await assertSupplierNameFree(tx, name, supplierId);
      // A field that is sent empty is cleared; a field that is not sent stays unchanged.
      const opt = (k: keyof typeof b) => (Object.prototype.hasOwnProperty.call(raw, k) ? (b[k] as string | null) : undefined);
      const data = {
        name,
        company: opt("company"),
        contactPerson: opt("contactPerson"),
        phone: opt("phone"),
        address: opt("address"),
        panVat: opt("panVat"),
        pan: opt("pan"),
        vatNo: opt("vatNo"),
        regNo: opt("regNo"),
        paymentTerms: opt("paymentTerms"),
        email: opt("email"),
        notes: opt("notes"),
      };
      const changes = changesOf(current, { ...data, openingBalance });
      await tx.supplier.update({ where: { id: supplierId }, data: { ...data, openingBalance } });
      if (openingBalance !== undefined) await rebalanceSupplier(tx, supplierId);
      if (Object.keys(changes).length) {
        await audit(tx, {
          pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS",
          action: "SUPPLIER_UPDATED", entity: "Supplier", entityId: supplierId, metadata: { changes } as Prisma.InputJsonValue, request: req,
        });
      }
      return tx.supplier.findUniqueOrThrow({ where: { id: supplierId } });
    });
    return NextResponse.json(supplier);
  } catch (e) {
    return apiError(e);
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ perm: ["suppliers", "delete"] });
    const supplierId = supplierIdFrom((await params).id);
    if (await supplierHasTransactions(db, supplierId)) {
      // Preserve financial history integrity — archive instead of deleting. An archived
      // supplier can still be paid (to settle what is owed) but gets no new purchases.
      const archived = await db.supplier.update({ where: { id: supplierId }, data: { isActive: false } });
      return NextResponse.json({ ok: true, archived: true, supplier: archived });
    }
    await db.supplier.delete({ where: { id: supplierId } });
    return NextResponse.json({ ok: true, archived: false });
  } catch (e) {
    return apiError(e);
  }
}
