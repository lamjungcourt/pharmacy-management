import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, readJson, requireJson } from "@/lib/api-error";
import { reconcileSuppliers } from "@/lib/supplier-reconcile";

// Read-only check of every supplier balance against its records.
export async function GET() {
  try {
    const { db } = await requireTenant({ admin: true, access: "read" });
    return NextResponse.json(await reconcileSuppliers(db));
  } catch (e) {
    return apiError(e);
  }
}

// { fix: true } recomputes derived data (allocations and cached balances) for
// suppliers with issues. Purchases, payments and returns are never modified.
export async function POST(req: Request) {
  try {
    const { db } = await requireTenant({ admin: true });
    requireJson(req);
    const b = await readJson<{ fix?: unknown }>(req);
    return NextResponse.json(await reconcileSuppliers(db, { fix: b.fix === true }));
  } catch (e) {
    return apiError(e);
  }
}
