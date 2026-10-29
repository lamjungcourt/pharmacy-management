import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseBusinessDate, parseOrThrow } from "@/lib/validation/common";
import { supplierPaymentInput } from "@/lib/validation/supplier";
import { paymentInclude, recordSupplierPayment } from "@/lib/supplier-payments";

function supplierIdFrom(id: string) {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid supplier");
  return n;
}

// Payment history for one supplier, newest first (paged).
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ perm: ["supplierPayments", "view"] });
    const supplierId = supplierIdFrom((await params).id);
    // Only this pharmacy's suppliers exist for the caller.
    if (!(await db.supplier.findFirst({ where: { id: supplierId }, select: { id: true } }))) throw httpError(404, "Supplier not found");
    const { searchParams } = new URL(req.url);
    const page = Math.max(1, Number(searchParams.get("page") ?? 1) || 1);
    const pageSize = Math.min(200, Math.max(1, Number(searchParams.get("pageSize") ?? 50) || 50));
    const [total, payments] = await Promise.all([
      db.supplierPayment.count({ where: { supplierId } }),
      db.supplierPayment.findMany({
        where: { supplierId },
        include: paymentInclude,
        orderBy: [{ paidDate: "desc" }, { id: "desc" }],
        skip: (page - 1) * pageSize,
        take: pageSize,
      }),
    ]);
    return NextResponse.json({ page, pageSize, total, payments });
  } catch (e) {
    return apiError(e);
  }
}

// Record a payment to a supplier. Admin only. Amounts beyond what is currently owed
// are kept as supplier advance and applied automatically to future purchases.
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["supplierPayments", "add"] });
    const db = session.db;
    requireJson(req);
    const supplierId = supplierIdFrom((await params).id);
    const input = parseOrThrow(supplierPaymentInput, await readJson(req));
    const paidDate = parseBusinessDate(input.paidDate, "paidDate");
    const result = await db.$transaction((tx) =>
      recordSupplierPayment(tx, {
        supplierId,
        amount: input.amount,
        paidDate,
        method: input.method,
        reference: input.reference,
        notes: input.notes,
        idempotencyKey: input.idempotencyKey,
        userId: session.id,
      })
    );
    return NextResponse.json(result, { status: result.replayed ? 200 : 201 });
  } catch (e) {
    return apiError(e);
  }
}
