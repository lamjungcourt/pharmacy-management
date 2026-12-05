import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { vatSummary } from "@/lib/vat-report";

// RC3: VAT summary for a date range (default: this calendar month so far).
export async function GET(req: Request) {
  try {
    const { db } = await requireTenant({ perm: ["reports", "view"] });
    const { searchParams } = new URL(req.url);
    const ymd = /^\d{4}-\d{2}-\d{2}$/;
    const fromS = searchParams.get("from");
    const toS = searchParams.get("to");
    if ((fromS && !ymd.test(fromS)) || (toS && !ymd.test(toS))) throw httpError(400, "Dates must be YYYY-MM-DD");
    const now = new Date();
    const from = fromS ? new Date(`${fromS}T00:00:00`) : new Date(now.getFullYear(), now.getMonth(), 1);
    const to = toS ? new Date(`${toS}T23:59:59.999`) : now;
    if (from > to) throw httpError(400, "'from' must be on or before 'to'");
    return NextResponse.json(await vatSummary(db, from, to));
  } catch (e) {
    return apiError(e);
  }
}
