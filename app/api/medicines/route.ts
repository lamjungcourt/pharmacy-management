import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { apiError } from "@/lib/api-error";
import { requireAnyPermission, requirePermission, canSeeCostPrices, omitCostFields } from "@/lib/authz";

export async function GET(req: Request) {
  try {
    // The medicine list feeds several screens (POS, stock, purchases, purchase returns), so any of them can read it.
    const ctx = await requireAnyPermission([
      ["medicines", "view"],
      ["stock", "view"],
      ["billing", "view"],
      ["purchases", "view"],
      ["purchaseReturns", "view"],
    ]);
    const q = new URL(req.url).searchParams.get("q") ?? "";
    const medicines = await db.medicine.findMany({
      where: {
        OR: [
          { name: { contains: q, mode: "insensitive" } },
          { genericName: { contains: q, mode: "insensitive" } },
          { sku: { contains: q, mode: "insensitive" } },
          { batches: { some: { batchNumber: { contains: q, mode: "insensitive" } } } },
        ],
      },
      include: { batches: { include: { supplier: true }, orderBy: { expiryDate: "asc" } } },
      orderBy: { name: "asc" },
    });
    // Buy rates (with selling rates) reveal profit margins — only send them to users allowed to see cost data.
    return NextResponse.json(canSeeCostPrices(ctx.permissions) ? medicines : omitCostFields(medicines));
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await requirePermission("medicines", "add");
    const b = await req.json();
    if (!b.name || typeof b.name !== "string" || !b.name.trim()) {
      const e = new Error("Medicine name is required") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    const minStock = Number(b.minStock ?? 0);
    if (!Number.isFinite(minStock) || minStock < 0) {
      const e = new Error("Minimum stock must be a non-negative number") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    let batchData: Record<string, unknown> | undefined;
    if (b.batchNumber) {
      // The same validation the purchases endpoint applies to a new batch — this create path bypasses
      // /api/purchases entirely, so without these checks a NaN/negative/Infinity rate or quantity (or a
      // malformed expiry date) could slip a corrupt batch straight into stock.
      const purchaseRate = Number(b.purchaseRate);
      const sellingRate = Number(b.sellingRate);
      const quantity = Number(b.quantity);
      const freeQuantity = Number(b.freeQuantity ?? 0);
      const expiryDate = new Date(b.expiryDate);
      if (!Number.isFinite(purchaseRate) || purchaseRate < 0) {
        const e = new Error("Purchase rate must be a non-negative number") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      if (!Number.isFinite(sellingRate) || sellingRate < 0) {
        const e = new Error("Selling rate must be a non-negative number") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      if (!Number.isInteger(quantity) || quantity < 0) {
        const e = new Error("Quantity must be a non-negative whole number") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      if (!Number.isInteger(freeQuantity) || freeQuantity < 0) {
        const e = new Error("Free quantity must be a non-negative whole number") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      if (Number.isNaN(expiryDate.getTime())) {
        const e = new Error("Invalid expiry date") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      const supplierId = b.supplierId ? Number(b.supplierId) : undefined;
      if (supplierId !== undefined && (!Number.isInteger(supplierId) || supplierId <= 0)) {
        const e = new Error("Invalid supplier") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      batchData = {
        batchNumber: b.batchNumber,
        purchaseRate,
        sellingRate,
        quantity,
        freeQuantity,
        expiryDate,
        // Optional — lets the first batch of a newly added medicine record who it was bought from.
        supplierId,
      };
    }
    const m = await db.medicine.create({
      data: {
        name: b.name.trim(),
        genericName: b.genericName,
        manufacturer: b.manufacturer,
        category: b.category,
        unit: b.unit ?? "unit",
        sku: b.sku,
        minStock,
        batches: batchData ? { create: batchData as any } : undefined,
      },
      include: { batches: true },
    });
    return NextResponse.json(canSeeCostPrices(ctx.permissions) ? m : omitCostFields(m), { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
