import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";

// Find supplier payments across all suppliers by receipt number (SPR-000127, or just
// 127) or by the bank/cheque/transaction reference — answers "which receipt proves
// we paid this supplier?". Admin only. Voided payments are included (marked VOIDED).
export async function GET(req: Request) {
  try {
    const { db } = await requireTenant({ perm: ["supplierPayments", "view"] });
    const q = (new URL(req.url).searchParams.get("q") ?? "").trim();
    const isNumber = /^\d+$/.test(q);
    // A receipt number may be typed as just its digits ("127"); other text needs 2+ characters.
    if (!q || (!isNumber && q.length < 2)) throw httpError(400, "Enter a receipt number or at least 2 characters to search");
    const digits = isNumber ? q.padStart(6, "0") : null;
    const payments = await db.supplierPayment.findMany({
      where: {
        OR: [
          { paymentNo: { contains: q, mode: "insensitive" } },
          ...(digits ? [{ paymentNo: { endsWith: digits } }] : []),
          { reference: { contains: q, mode: "insensitive" } },
        ],
      },
      include: { supplier: { select: { id: true, name: true } }, createdBy: { select: { name: true } } },
      orderBy: { id: "desc" },
      take: 50,
    });
    return NextResponse.json(payments);
  } catch (e) {
    return apiError(e);
  }
}
