import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { supplierCreateInput } from "@/lib/validation/supplier";
import { lockSupplier, rebalanceSupplier } from "@/lib/supplier-ledger";
import { fromPaisa, toPaisa } from "@/lib/money";

// Supplier list. `dueAmount` is the cached ledger balance (positive = payable,
// negative = supplier advance); `payable` / `advance` split it for display.
export async function GET(req: Request) {
  try {
    const { db } = await requireTenant({ perm: ["suppliers", "view"] });
    const { searchParams } = new URL(req.url);
    const q = searchParams.get("q") ?? "";
    const includeInactive = searchParams.get("includeInactive") === "1";
    const suppliers = await db.supplier.findMany({
      where: {
        AND: [
          includeInactive ? {} : { isActive: true },
          q
            ? { OR: [{ name: { contains: q, mode: "insensitive" } }, { company: { contains: q, mode: "insensitive" } }] }
            : {},
        ],
      },
      orderBy: { name: "asc" },
    });
    return NextResponse.json(
      suppliers.map((s) => ({
        ...s,
        payable: fromPaisa(Math.max(0, toPaisa(s.dueAmount))),
        advance: fromPaisa(Math.max(0, -toPaisa(s.dueAmount))),
      }))
    );
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req: Request) {
  try {
    const { db, pharmacyId } = await requireTenant({ perm: ["suppliers", "add"] });
    requireJson(req);
    const b = parseOrThrow(supplierCreateInput, await readJson(req));
    const supplier = await db.$transaction(async (tx) => {
      const s = await tx.supplier.create({
        data: {
          pharmacyId,
          name: b.name,
          company: b.company,
          contactPerson: b.contactPerson,
          phone: b.phone,
          address: b.address,
          panVat: b.panVat,
          pan: b.pan,
          vatNo: b.vatNo,
          regNo: b.regNo,
          paymentTerms: b.paymentTerms,
          email: b.email,
          notes: b.notes,
          openingBalance: b.openingBalance,
        },
      });
      await lockSupplier(tx, s.id);
      await rebalanceSupplier(tx, s.id);
      return tx.supplier.findUniqueOrThrow({ where: { id: s.id } });
    });
    return NextResponse.json(supplier, { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
