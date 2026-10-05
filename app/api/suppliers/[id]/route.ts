import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { apiError } from "@/lib/api-error";
import { requireAnyPermission, requirePermission, canSeeCostPrices, omitCostFields } from "@/lib/authz";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireAnyPermission([
      ["suppliers", "view"],
      ["purchases", "view"],
      ["purchaseReturns", "view"],
    ]);
    const { id } = await params;
    const supplier = await db.supplier.findUnique({
      where: { id: Number(id) },
      include: {
        // Medicines this supplier currently shows as "current supplier" on a batch.
        batches: { include: { medicine: true }, orderBy: { expiryDate: "asc" } },
        // Full purchase/invoice history — never overwritten, so this stays complete even after a
        // batch has since been restocked from a different supplier.
        purchases: {
          include: { items: { include: { medicine: true, batch: true } } },
          orderBy: { id: "desc" },
        },
        payments: { orderBy: { id: "desc" } },
      },
    });
    if (!supplier) {
      const e = new Error("Supplier not found") as Error & { status?: number };
      e.status = 404;
      throw e;
    }
    // Same redaction rule as elsewhere: buy rates reveal profit margins, so strip them (recursively)
    // for anyone not permitted to see cost/profit data.
    return NextResponse.json(canSeeCostPrices(ctx.permissions) ? supplier : omitCostFields(supplier));
  } catch (e) {
    return apiError(e);
  }
}

export async function PUT(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePermission("suppliers", "edit");
    const { id } = await params;
    const b = await req.json();
    const supplier = await db.supplier.update({
      where: { id: Number(id) },
      data: {
        name: b.name,
        company: b.company || undefined,
        phone: b.phone || undefined,
        address: b.address || undefined,
        panNumber: b.panNumber || undefined,
        vatNumber: b.vatNumber || undefined,
        email: b.email || undefined,
        notes: b.notes || undefined,
      },
    });
    return NextResponse.json(supplier);
  } catch (e) {
    return apiError(e);
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePermission("suppliers", "delete");
    const { id } = await params;
    await db.supplier.delete({ where: { id: Number(id) } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return apiError(e);
  }
}
