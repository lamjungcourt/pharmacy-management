import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { toCsv } from "@/lib/import-export/csv";
import { nepalDateTime } from "@/lib/nepal-time";
import { parseNepalRange } from "@/lib/customer-ledger";
import { getStockLedger } from "@/lib/stock-ledger";

const day = (iso: string) => nepalDateTime(iso).replace(/,.*$/, "");

// Stock ledger (quantities only, no cost) for one medicine.
//   ?medicineId=ID&from=YYYY-MM-DD&to=YYYY-MM-DD   (Nepal days; earlier movements brought forward)
//   &format=csv                                     download
export async function GET(req: Request) {
  try {
    const { db } = await requireTenant({ perm: ["stock", "view"] });
    const { searchParams } = new URL(req.url);
    const medicineId = Number(searchParams.get("medicineId"));
    const fromS = searchParams.get("from") || null;
    const toS = searchParams.get("to") || null;
    const ledger = await getStockLedger(db, medicineId, parseNepalRange(fromS, toS));
    if (searchParams.get("format") === "csv") {
      const headers = ["Date", "Reference", "Type", "Batch No.", "Supplier / Customer", "User", "Quantity In", "Quantity Out", "Running Stock"];
      const rows: (string | number)[][] = [
        ["", "", fromS ? "Brought forward" : "Opening", "", fromS ? `Before ${fromS}` : "", "", "", "", ledger.broughtForward],
        ...ledger.entries.map((e) => [day(e.date), e.reference, e.typeLabel, e.batchNumber, e.party, e.user, e.quantityIn, e.quantityOut, e.balance]),
        ["", "", "Closing stock", "", toS ? `As of ${toS}` : "", "", ledger.totals.in, ledger.totals.out, ledger.closingStock],
      ];
      const name = `stock-ledger-${medicineId}${fromS ? `-${fromS}` : ""}${toS ? `-to-${toS}` : ""}.csv`;
      return new NextResponse(toCsv(headers, rows), {
        headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" },
      });
    }
    return NextResponse.json(ledger);
  } catch (e) {
    return apiError(e);
  }
}
