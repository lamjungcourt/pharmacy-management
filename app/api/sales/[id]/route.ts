import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { getPharmacyProfile } from "@/lib/pharmacy-profile";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { z } from "zod";
import { parseOrThrow } from "@/lib/validation/common";
import { parseAmount } from "@/lib/money";
import { editSale } from "@/lib/sale-edit";
import { canSeeCost, redactSaleForRole } from "@/lib/authz";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ perm: ["salesHistory", "view"] });
  const db = session.db;
    const admin = canSeeCost(session);
    const { id } = await params;
    const sale = await db.sale.findFirst({
      where: { OR: [{ id: Number(id) || -1 }, { invoiceNo: id }] },
      include: {
        customer: true,
        cashier: { select: { id: true, name: true } },
        items: { include: { medicine: true, batch: true } },
        returns: { select: { items: { select: { saleItemId: true, quantity: true } } } },
        revisions: { select: { revisionNo: true, reason: true, createdAt: true, editedById: true, snapshot: true }, orderBy: { revisionNo: "asc" } },
      },
    });
    if (!sale) {
      const e = new Error("Sale not found") as Error & { status?: number };
      e.status = 404;
      throw e;
    }
    const settings = await getPharmacyProfile(db, session.pharmacyId);
    // Already-returned quantity per line (so the Returns screen can show what is left).
    const returned = new Map<number, number>();
    for (const r of sale.returns) for (const it of r.items) returned.set(it.saleItemId, (returned.get(it.saleItemId) ?? 0) + it.quantity);
    const { returns: _r, ...rest } = sale;
    // Earlier versions of an edited bill: totals only for everyone; full line detail stays in the audit trail.
    const revisions = rest.revisions.map((r) => {
      const snap = r.snapshot as { total?: number; tax?: number; discount?: number; paid?: number };
      return { revisionNo: r.revisionNo, reason: r.reason, createdAt: r.createdAt, total: snap.total, tax: snap.tax, discount: snap.discount, paid: snap.paid };
    });
    const withReturned = { ...rest, revisions, items: rest.items.map((it) => ({ ...it, returnedQty: returned.get(it.id) ?? 0 })) };
    return NextResponse.json({ sale: redactSaleForRole(withReturned, admin), settings });
  } catch (e) {
    return apiError(e);
  }
}

const editInput = z.object({
  items: z
    .array(z.object({ medicineId: z.coerce.number().int().positive(), batchId: z.union([z.coerce.number().int().positive(), z.null()]).optional(), quantity: z.coerce.number().int("Quantity must be a whole number").positive("Quantity must be greater than zero") }))
    .min(1, "An invoice needs at least one item")
    .max(500),
  discount: z.unknown().optional(),
  paid: z.unknown().optional(),
  reason: z.string({ required_error: "A reason is required" }).trim().min(3, "Give a reason (at least 3 characters)").max(500),
});

// RC3: edit a sales invoice (Pharmacy Admin, reason required, audited, revision kept).
// See lib/sale-edit.ts for the rules.
export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true });
    requireJson(req);
    const saleId = Number((await params).id);
    if (!Number.isInteger(saleId) || saleId <= 0) throw httpError(400, "Invalid sale");
    const b = parseOrThrow(editInput, await readJson(req));
    const discount = b.discount === undefined || b.discount === null || b.discount === "" ? 0 : parseAmount(b.discount, "Discount", { allowZero: true });
    const paid = b.paid === undefined || b.paid === null || b.paid === "" ? null : parseAmount(b.paid, "Amount paid", { allowZero: true });
    const result = await session.db.$transaction(
      (tx) => editSale(tx, { id: session.id, username: session.username, role: session.role, pharmacyId: session.pharmacyId }, saleId, { items: b.items, discount, paid, reason: b.reason, request: req }),
      { timeout: 30_000 }
    );
    return NextResponse.json({ ...result, sale: redactSaleForRole(result.sale, canSeeCost(session)) });
  } catch (e) {
    return apiError(e);
  }
}
