import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { getPharmacyProfile } from "@/lib/pharmacy-profile";
import { apiError } from "@/lib/api-error";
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
    const withReturned = { ...rest, items: rest.items.map((it) => ({ ...it, returnedQty: returned.get(it.id) ?? 0 })) };
    return NextResponse.json({ sale: redactSaleForRole(withReturned, admin), settings });
  } catch (e) {
    return apiError(e);
  }
}
