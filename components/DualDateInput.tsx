"use client";
import { useEffect, useRef, useState } from "react";
import { BS_MAX_YEAR, BS_MIN_YEAR, BS_MONTHS, adToBs, bsMonthDays, bsToAd, formatAD, formatBS, parseDmy } from "@/lib/nepali-date";

// Date entry in English (AD) or Nepali (BS) calendar, shown as DD/MM/YYYY.
// The value is always the AD calendar date "YYYY-MM-DD" (the app's existing storage
// convention); BS is converted exactly with lib/nepali-date.ts.
//   AD: type DD/MM/YYYY or pick from the calendar.
//   BS: type DD/MM/YYYY or choose day / month / year.
// The other calendar's date is always shown underneath.

type Mode = "AD" | "BS";
const pad = (n: number) => String(n).padStart(2, "0");

export default function DualDateInput({
  value,
  onChange,
  max,
  testId,
}: {
  value: string;
  onChange: (adYmd: string) => void;
  /** Latest allowed AD date "YYYY-MM-DD" (e.g. today). */
  max?: string;
  testId?: string;
}) {
  const [mode, setMode] = useState<Mode>("AD");
  const [text, setText] = useState("");
  const [error, setError] = useState("");
  const pickerRef = useRef<HTMLInputElement>(null);

  // Keep the text in step with the value and the chosen calendar.
  useEffect(() => {
    setText(value ? (mode === "AD" ? formatAD(value) : formatBS(value)) : "");
    setError("");
  }, [value, mode]);

  function accept(ad: string | null, what: string) {
    if (!ad) { setError(`${what} is not a valid ${mode} date`); return; }
    if (max && ad > max) { setError("The date cannot be in the future"); return; }
    setError("");
    onChange(ad);
  }

  function commitText(t: string) {
    const p = parseDmy(t);
    if (!p) { setError("Use DD/MM/YYYY"); return; }
    if (mode === "AD") {
      const ad = `${p.year}-${pad(p.month)}-${pad(p.day)}`;
      const d = new Date(ad + "T00:00:00Z");
      accept(!Number.isNaN(d.getTime()) && d.getUTCDate() === p.day && d.getUTCMonth() + 1 === p.month ? ad : null, t);
    } else {
      if (p.year < BS_MIN_YEAR || p.year > BS_MAX_YEAR) { setError(`BS dates from ${BS_MIN_YEAR} to ${BS_MAX_YEAR} are supported`); return; }
      accept(bsToAd(p.year, p.month, p.day), t);
    }
  }

  const bs = value ? adToBs(value) : null;
  const bsYear = bs?.year ?? 2083;
  const bsMonth = bs?.month ?? 1;
  const setBsPart = (y: number, m: number, d: number) => accept(bsToAd(y, m, Math.min(d, bsMonthDays(y, m))), `${pad(d)}/${pad(m)}/${y}`);

  return (
    <span className="dualDate" data-testid={testId} style={{ display: "grid", gap: 4 }}>
      <span style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        <span role="group" aria-label="Calendar" style={{ display: "inline-flex", border: "1px solid #ccd4df", borderRadius: 7, overflow: "hidden" }}>
          {(["AD", "BS"] as Mode[]).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => setMode(m)}
              aria-pressed={mode === m}
              data-testid={testId ? `${testId}-${m}` : undefined}
              className={mode === m ? "" : "ghost"}
              style={{ padding: "6px 10px", borderRadius: 0, border: "none", fontSize: 12 }}
            >
              {m}
            </button>
          ))}
        </span>
        <input
          inputMode="numeric"
          placeholder={`DD/MM/YYYY (${mode})`}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={(e) => e.target.value.trim() && commitText(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), commitText((e.target as HTMLInputElement).value))}
          style={{ width: 130 }}
          aria-label={`Date (${mode}) DD/MM/YYYY`}
          data-testid={testId ? `${testId}-text` : undefined}
        />
        {mode === "AD" ? (
          <>
            <button type="button" className="ghost" style={{ padding: "6px 8px" }} title="Pick a date" onClick={() => pickerRef.current?.showPicker?.()}>📅</button>
            <input
              ref={pickerRef}
              type="date"
              value={value}
              max={max}
              onChange={(e) => e.target.value && accept(e.target.value, e.target.value)}
              tabIndex={-1}
              aria-hidden
              style={{ position: "absolute", opacity: 0, width: 1, height: 1, pointerEvents: "none" }}
            />
          </>
        ) : (
          <span style={{ display: "inline-flex", gap: 4 }}>
            <select aria-label="BS day" value={bs?.day ?? ""} onChange={(e) => setBsPart(bsYear, bsMonth, Number(e.target.value))} style={{ width: "auto" }}>
              {Array.from({ length: bsMonthDays(bsYear, bsMonth) || 32 }, (_, i) => i + 1).map((d) => <option key={d} value={d}>{pad(d)}</option>)}
            </select>
            <select aria-label="BS month" value={bsMonth} onChange={(e) => setBsPart(bsYear, Number(e.target.value), bs?.day ?? 1)} style={{ width: "auto" }}>
              {BS_MONTHS.map((n, i) => <option key={n} value={i + 1}>{pad(i + 1)} {n}</option>)}
            </select>
            <select aria-label="BS year" value={bsYear} onChange={(e) => setBsPart(Number(e.target.value), bsMonth, bs?.day ?? 1)} style={{ width: "auto" }}>
              {Array.from({ length: BS_MAX_YEAR - BS_MIN_YEAR + 1 }, (_, i) => BS_MAX_YEAR - i).map((y) => <option key={y} value={y}>{y}</option>)}
            </select>
          </span>
        )}
      </span>
      <small className="muted" data-testid={testId ? `${testId}-both` : undefined}>
        {value ? `${formatAD(value)} AD = ${formatBS(value) || "—"} BS` : "No date"}
      </small>
      {error && <small style={{ color: "#c0392b" }} role="alert">{error}</small>}
    </span>
  );
}
