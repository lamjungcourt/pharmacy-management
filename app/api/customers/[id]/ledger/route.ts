import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { toCsv } from "@/lib/import-export/csv";
import { nepalDateTime } from "@/lib/nepal-time";
import { CUSTOMER_LEDGER_TYPE_LABEL, CUSTOMER_LEDGER_TYPES, getCustomerLedger, parseNepalRange, type CustomerLedgerType } from "@/lib/customer-ledger";

// Balance shown as an amount plus a status, so a credit balance never reads as a negative due.
const balanceCols = (b: number) => [Math.abs(b).toFixed(2), b > 0.004 ? "Receivable" : b < -0.004 ? "Credit balance" : "Settled"];
const day = (iso: string) => nepalDateTime(iso).replace(/,.*$/, "");

// Customer ledger (statement) derived from sales, payments, returns and adjustments.
//   ?from=YYYY-MM-DD&to=YYYY-MM-DD   optional period in Nepal time (earlier entries are brought forward)
//   ?type=CREDIT_SALE,PAYMENT         optional transaction-type filter (rows only; balances stay true)
//   ?q=text                            invoice / payment reference search
//   ?format=csv                        download the filtered statement as CSV
export async function GET(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { db } = await requireTenant({ perm: ["customers", "view"] });
    const customerId = Number((await params).id);
    if (!Number.isInteger(customerId) || customerId <= 0) throw httpError(400, "Invalid customer");
    const { searchParams } = new URL(req.url);
    const fromS = searchParams.get("from") || null;
    const toS = searchParams.get("to") || null;
    const range = parseNepalRange(fromS, toS);
    const typeParam = (searchParams.get("type") ?? "").trim();
    const types = typeParam ? typeParam.split(",").map((t) => t.trim().toUpperCase()).filter(Boolean) : [];
    for (const t of types) if (!CUSTOMER_LEDGER_TYPES.includes(t as CustomerLedgerType)) throw httpError(400, `Unknown transaction type: ${t}`);
    const q = (searchParams.get("q") ?? "").slice(0, 100);
    const ledger = await getCustomerLedger(db, customerId, { ...range, types: types as CustomerLedgerType[], q });

    if (searchParams.get("format") === "csv") {
      const headers = ["Date", "Reference", "Transaction Type", "Invoice", "Description", "Method", "Notes", "Debit (NPR)", "Credit (NPR)", "Running Balance (NPR)", "Status"];
      const rows: (string | number)[][] = [];
      rows.push(["", "", fromS ? "Balance brought forward" : "Opening position", "", fromS ? `Before ${fromS}` : "", "", "", "", "", ...balanceCols(ledger.broughtForward)]);
      for (const e of ledger.entries) {
        rows.push([
          day(e.date), e.reference, CUSTOMER_LEDGER_TYPE_LABEL[e.type], e.invoiceNo ?? "", e.description,
          e.type === "PAYMENT" ? e.method ?? "Not recorded" : "", e.notes ?? "", e.debit.toFixed(2), e.credit.toFixed(2), ...balanceCols(e.balance),
        ]);
      }
      rows.push(["", "", "Closing balance", "", toS ? `As of ${toS}` : "", "", "", ledger.totals.debit.toFixed(2), ledger.totals.credit.toFixed(2), ...balanceCols(ledger.closingBalance)]);
      const name = `customer-${customerId}-ledger${fromS ? `-${fromS}` : ""}${toS ? `-to-${toS}` : ""}.csv`;
      return new NextResponse(toCsv(headers, rows), {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" },
      });
    }
    return NextResponse.json(ledger);
  } catch (e) {
    return apiError(e);
  }
}
