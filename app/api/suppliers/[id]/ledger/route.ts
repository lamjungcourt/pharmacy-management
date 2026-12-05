import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { getSupplierLedger, parseDateRange } from "@/lib/supplier-ledger";

// Balance shown as an amount plus a status, so an advance never reads as a negative due.
const balanceCols = (b: number) => [Math.abs(b).toFixed(2), b > 0.004 ? "Due" : b < -0.004 ? "Advance" : "Settled"];

const csvEscape = (v: unknown) => {
  const s = v == null ? "" : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// Chronological supplier ledger with running balance.
//   ?from=YYYY-MM-DD&to=YYYY-MM-DD   optional period (earlier entries are brought forward)
//   ?format=csv                       download as CSV
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ perm: ["suppliers", "view"] });
    const supplierId = Number((await params).id);
    if (!Number.isInteger(supplierId) || supplierId <= 0) throw httpError(400, "Invalid supplier");
    const { searchParams } = new URL(req.url);
    const range = parseDateRange(searchParams.get("from"), searchParams.get("to"));
    const ledger = await getSupplierLedger(db, supplierId, range);

    if (searchParams.get("format") === "csv") {
      const lines = [["Date", "Type", "Reference", "Description", "Method", "Transaction ref", "Debit (purchase)", "Credit (payment/return)", "Balance", "Status"].join(",")];
      if (range.from) lines.push(["", "BROUGHT_FORWARD", "", "Balance brought forward", "", "", "", "", ...balanceCols(ledger.broughtForward)].map(csvEscape).join(","));
      for (const e of ledger.entries) {
        lines.push(
          [e.date.slice(0, 10), e.type, e.reference, e.description, e.method ?? "", e.transactionRef ?? "", e.debit.toFixed(2), e.credit.toFixed(2), ...balanceCols(e.balance)]
            .map(csvEscape)
            .join(",")
        );
      }
      lines.push(["", "CLOSING", "", "Closing balance", "", "", ledger.totals.debit.toFixed(2), ledger.totals.credit.toFixed(2), ...balanceCols(ledger.closingBalance)].map(csvEscape).join(","));
      const name = `supplier-${supplierId}-ledger${searchParams.get("from") ? `-${searchParams.get("from")}` : ""}${searchParams.get("to") ? `-to-${searchParams.get("to")}` : ""}.csv`;
      return new NextResponse(lines.join("\n") + "\n", {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` },
      });
    }
    return NextResponse.json(ledger);
  } catch (e) {
    return apiError(e);
  }
}
