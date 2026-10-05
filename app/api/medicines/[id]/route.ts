import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { requireAnyPermission, requirePermission, canSeeCostPrices, omitCostFields } from "@/lib/authz";
import { apiError } from "@/lib/api-error";

export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    // Mirrors the list endpoint's permission set — any screen that can see medicines can open one.
    const ctx = await requireAnyPermission([
      ["medicines", "view"],
      ["stock", "view"],
      ["purchases", "view"],
      ["purchaseReturns", "view"],
    ]);
    const { id } = await params;
    const medicine = await db.medicine.findUnique({
      where: { id: Number(id) },
      include: {
        batches: {
          orderBy: { expiryDate: "asc" },
          include: {
            // "Current" supplier on the batch record itself — see the note in /api/purchases about
            // this being the most-recently-restocked-from supplier, not necessarily the only one ever.
            supplier: true,
            // Full, never-overwritten history of every purchase that touched this batch — this is how
            // "Medicine A, batch B001 from Supplier X, batch B002 from Supplier Y" (and even the same
            // batch restocked from a second supplier later) is reconstructed accurately for display.
            purchaseItems: {
              include: { purchase: { include: { supplier: true } } },
              orderBy: { id: "asc" },
            },
          },
        },
      },
    });
    if (!medicine) {
      const e = new Error("Medicine not found") as Error & { status?: number };
      e.status = 404;
      throw e;
    }
    // Buy rates reveal profit margins — redact them (recursively, including nested batches/purchaseItems)
    // for anyone not permitted to see cost/profit data, same rule as the medicine list endpoint.
    return NextResponse.json(canSeeCostPrices(ctx.permissions) ? medicine : omitCostFields(medicine));
  } catch (e) {
    return apiError(e);
  }
}

export async function DELETE(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    await requirePermission("medicines", "delete");
    const { id } = await params;
    // Deleting the medicine also removes its batches (onDelete: Cascade in the schema).
    // If any batch was ever used in a sale, purchase, or return, the delete is blocked
    // (see apiError P2003/P2014 handling) to protect historical records.
    await db.medicine.delete({ where: { id: Number(id) } });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return apiError(e);
  }
}
