// CSV reading and writing — independent of any spreadsheet library (approved Q6).
//
// Reading: UTF-8 with or without BOM, comma separated, RFC 4180 quoting ("a ""b"""),
// CRLF / LF line ends, quoted fields may contain commas and line breaks.
// Writing: UTF-8 with BOM (so Excel shows Nepali text correctly), CRLF, every field
// quoted when needed, and spreadsheet formula injection neutralised.

/** Parse CSV text into rows of cell strings. */
export function parseCsv(text: string): string[][] {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        i++;
        continue;
      }
      field += c;
      i++;
      continue;
    }
    if (c === '"' && field === "") {
      quoted = true;
      i++;
      continue;
    }
    if (c === ",") {
      row.push(field);
      field = "";
      i++;
      continue;
    }
    if (c === "\r" || c === "\n") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      i += c === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += c;
    i++;
  }
  if (quoted) throw new Error("The CSV file has a quote (\") that is never closed");
  if (field !== "" || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Spreadsheet formula injection: a cell starting with = + - @ (or a tab / carriage
 * return) could run as a formula when the file is opened in Excel. Text cells like that
 * get a leading apostrophe. Real numbers (e.g. -5 for a stock movement) are kept.
 */
export function neutralizeFormula(value: string): string {
  if (value === "") return value;
  if (/^[=+\-@\t\r]/.test(value) && !/^[-+]?\d+(\.\d+)?$/.test(value)) return `'${value}`;
  return value;
}

export type Cell = string | number | boolean | null | undefined | Date;

export function cellText(v: Cell): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return v.toISOString().slice(0, 10);
  if (typeof v === "boolean") return v ? "Yes" : "No";
  return String(v);
}

function csvField(v: Cell): string {
  const s = neutralizeFormula(cellText(v));
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** CSV text with BOM. */
export function toCsv(headers: string[], rows: Cell[][]): string {
  const lines = [headers.map(csvField).join(","), ...rows.map((r) => r.map(csvField).join(","))];
  return "﻿" + lines.join("\r\n") + "\r\n";
}
