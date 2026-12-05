import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { createDraft } from "@/lib/purchase-drafts";

const actorOf = (s: { id: number; username: string; role: "PHARMACY_ADMIN" | "CASHIER" | "SUPER_ADMIN"; pharmacyId: number }) => ({ id: s.id, username: s.username, role: s.role, pharmacyId: s.pharmacyId });

// RC3: open purchase drafts (newest first). Drafts never change stock or balances.
export async function GET() {
  try {
    const { db } = await requireTenant({ perm: ["purchases", "view"] });
    const drafts = await db.purchaseDraft.findMany({ where: { status: "DRAFT" }, orderBy: { updatedAt: "desc" }, take: 100 });
    const supplierIds = [...new Set(drafts.map((d) => d.supplierId).filter((x): x is number => x != null))];
    const userIds = [...new Set(drafts.flatMap((d) => [d.createdById, d.updatedById]).filter((x): x is number => x != null))];
    const [suppliers, users] = await Promise.all([
      db.supplier.findMany({ where: { id: { in: supplierIds } }, select: { id: true, name: true } }),
      db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true } }),
    ]);
    const sName = new Map(suppliers.map((s) => [s.id, s.name]));
    const uName = new Map(users.map((u) => [u.id, u.name]));
    return NextResponse.json(
      drafts.map((d) => {
        const items = Array.isArray((d.data as { items?: unknown[] }).items) ? ((d.data as { items: { medicineId?: unknown }[] }).items) : [];
        return {
          id: d.id, version: d.version, invoiceNo: d.invoiceNo, supplierId: d.supplierId, supplierName: d.supplierId ? sName.get(d.supplierId) ?? null : null,
          lines: items.filter((l) => l && l.medicineId).length, createdAt: d.createdAt, updatedAt: d.updatedAt,
          createdById: d.createdById, createdBy: d.createdById ? uName.get(d.createdById) ?? null : null, updatedBy: d.updatedById ? uName.get(d.updatedById) ?? null : null,
        };
      })
    );
  } catch (e) {
    return apiError(e);
  }
}

// Save Draft (first save). Body: { data: <purchase form> }.
export async function POST(req: Request) {
  try {
    const session = await requireTenant({ perm: ["purchases", "add"] });
    requireJson(req);
    const b = await readJson<{ data?: unknown }>(req);
    const draft = await session.db.$transaction((tx) => createDraft(tx, actorOf(session), b.data, req));
    return NextResponse.json(draft, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
