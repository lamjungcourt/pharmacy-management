// File responses and file names for import templates and exports.
import { NextResponse } from "next/server";
import { toCsv, type Cell } from "./csv";
import { writeXlsx, type SheetSpec } from "./xlsx";

export function stamp(now = new Date()) {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

export function safeName(s: string) {
  return s.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "") || "export";
}

export function parseFormat(v: string | null): "xlsx" | "csv" {
  return v === "csv" ? "csv" : "xlsx";
}

export async function fileResponse(
  format: "xlsx" | "csv",
  baseName: string,
  sheet: { name: string; headers: string[]; rows: Cell[][] },
  extraSheets: SheetSpec[] = []
) {
  const fileName = `${safeName(baseName)}.${format}`;
  const disposition = `attachment; filename="${fileName}"`;
  if (format === "csv") {
    return new NextResponse(toCsv(sheet.headers, sheet.rows), {
      headers: { "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": disposition, "Cache-Control": "no-store" },
    });
  }
  const buf = await writeXlsx([sheet, ...extraSheets]);
  return new NextResponse(new Uint8Array(buf), {
    headers: {
      "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "Content-Disposition": disposition,
      "Cache-Control": "no-store",
    },
  });
}
