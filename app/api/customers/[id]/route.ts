import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { audit } from "@/lib/audit";
import { assertCustomerUnique, changesOf, customerEditInput } from "@/lib/party-edit";
import type { Prisma } from "@prisma/client";
import { canSeeCost, redactSaleForRole, redactSaleItemForRole } from "@/lib/authz";

// Customer profile: info + full sales history + payments (requirement #9).
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const customerId = Number(id);
    const session = await requireTenant({ perm: ["customers", "view"] });
  const db = session.db;
    const admin = canSeeCost(session);

    const customer = await db.customer.findUnique({ where: { id: customerId } });
    if (!customer) {
      const e = new Error("Customer not found") as Error & { status?: number };
      e.status = 404;
      throw e;
    }

    const sales = await db.sale.findMany({
      where: { customerId },
      include: { items: { include: { medicine: true, batch: true } }, cashier: { select: { id: true, name: true } } },
      orderBy: { id: "desc" },
    });

    const returns = await db.return.findMany({
      where: { sale: { customerId } },
      include: { sale: { select: { invoiceNo: true } }, items: { include: { saleItem: { include: { medicine: true } } } } },
      orderBy: { id: "desc" },
    });

    const payments = await db.customerPayment.findMany({ where: { customerId }, orderBy: { id: "desc" }, take: 100 });

    const safeSales = sales.map((s) => redactSaleForRole(s, admin));
    // Return lines carry the original sale item (purchaseRate = cost): strip for cashiers.
    const safeReturns = admin ? returns : returns.map((r) => ({ ...r, items: r.items.map((it) => ({ ...it, saleItem: redactSaleItemForRole(it.saleItem as any, admin) })) }));
    const totalSales = sales.reduce((s, x) => s + x.total, 0);
    const totalPaid = sales.reduce((s, x) => s + x.paid, 0) + payments.reduce((s, p) => s + p.amount, 0);

    return NextResponse.json({
      customer,
      sales: safeSales,
      returns: safeReturns,
      payments,
      summary: { totalSales, totalPaid, outstanding: customer.dueAmount },
    });
  } catch (e) {
    return apiError(e);
  }
}

// Edit a customer's details (name, phone, address, email, PAN/VAT) by id. Balances and
// history are never changed here; sales, payments, returns and the ledger link by id,
// so the new name shows everywhere. Duplicate rule as in Import: same name + same phone.
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["customers", "edit"] });
    const { db, pharmacyId } = session;
    requireJson(req);
    const customerId = Number((await params).id);
    if (!Number.isInteger(customerId) || customerId <= 0) throw httpError(400, "Invalid customer");
    const b = parseOrThrow(customerEditInput, await readJson(req));
    const customer = await db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} AND "pharmacyId" = ${pharmacyId} FOR UPDATE`;
      if (locked.length === 0) throw httpError(404, "Customer not found");
      const before = await tx.customer.findUniqueOrThrow({ where: { id: customerId } });
      const data = { name: b.name.replace(/\s+/g, " "), phone: b.phone, address: b.address, email: b.email, panVat: b.panVat };
      await assertCustomerUnique(tx, data.name, data.phone !== undefined ? data.phone : before.phone, customerId);
      const changes = changesOf(before, data);
      if (Object.keys(changes).length === 0) return before;
      const updated = await tx.customer.update({ where: { id: customerId }, data });
      await audit(tx, {
        pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS",
        action: "CUSTOMER_UPDATED", entity: "Customer", entityId: customerId, metadata: { changes } as Prisma.InputJsonValue, request: req,
      });
      return updated;
    });
    return NextResponse.json(customer);
  } catch (e) {
    return apiError(e);
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ perm: ["customers", "delete"] });
    const { id } = await params;
    const customerId = Number(id);
    const used = await db.sale.count({ where: { customerId } });
    if (used > 0) {
      const archived = await db.customer.update({ where: { id: customerId }, data: { isActive: false } });
      return NextResponse.json({ ok: true, archived: true, customer: archived });
    }
    await db.customer.delete({ where: { id: customerId } });
    return NextResponse.json({ ok: true, archived: false });
  } catch (e) {
    return apiError(e);
  }
}
