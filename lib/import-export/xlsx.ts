// Excel (.xlsx) reading and writing with exceljs (approved in M0, Q6).
// Reading takes the FIRST sheet only; formulas are never calculated — a formula cell
// contributes only the value Excel last saved for it. Writing makes the header row bold
// and frozen, and neutralises formula injection like the CSV writer.
import ExcelJS from "exceljs";
import { cellText, neutralizeFormula, type Cell } from "./csv";

function ymd(d: Date): string {
  // Excel dates are stored without a time zone; exceljs gives them as UTC midnight.
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

function valueText(v: ExcelJS.CellValue): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return ymd(v);
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  if (typeof v === "string") return v;
  if (typeof v === "object") {
    if ("richText" in v && Array.isArray(v.richText)) return v.richText.map((t) => t.text).join("");
    if ("text" in v && typeof v.text === "string") return v.text; // hyperlink
    if ("result" in v) return valueText((v as { result?: ExcelJS.CellValue }).result ?? null); // formula: saved value only
    if ("error" in v) return "";
  }
  return String(v);
}

/** Rows of cell strings from the first sheet. */
export async function readXlsx(data: ArrayBuffer | Buffer): Promise<string[][]> {
  const wb = new ExcelJS.Workbook();
  try {
    // exceljs accepts a Node Buffer; copy an ArrayBuffer into one.
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(new Uint8Array(data));
    await wb.xlsx.load(buf as unknown as ArrayBuffer);
  } catch {
    throw new Error("This file could not be read as an Excel (.xlsx) workbook");
  }
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const rows: string[][] = [];
  const width = ws.columnCount;
  ws.eachRow({ includeEmpty: true }, (row, rowNumber) => {
    const out: string[] = [];
    for (let c = 1; c <= width; c++) out.push(valueText(row.getCell(c).value).trim());
    rows[rowNumber - 1] = out;
  });
  for (let i = 0; i < rows.length; i++) if (!rows[i]) rows[i] = [];
  return rows;
}

export type SheetSpec = { name: string; headers: string[]; rows: Cell[][]; widths?: number[] };

/** Workbook with one or more sheets; header row bold and frozen. */
export async function writeXlsx(sheets: SheetSpec[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Pharmacy Management";
  wb.created = new Date();
  for (const s of sheets) {
    const ws = wb.addWorksheet(s.name.slice(0, 31), { views: [{ state: "frozen", ySplit: 1 }] });
    ws.addRow(s.headers);
    ws.getRow(1).font = { bold: true };
    for (const r of s.rows) {
      ws.addRow(r.map((v) => (typeof v === "number" ? v : v instanceof Date ? cellText(v) : neutralizeFormula(cellText(v)))));
    }
    s.headers.forEach((h, i) => {
      ws.getColumn(i + 1).width = s.widths?.[i] ?? Math.min(40, Math.max(10, h.length + 2));
    });
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}
