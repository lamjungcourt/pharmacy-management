"use client";
// RC3.2: searchable medicine picker (accessible combobox). Searches the pharmacy's own active
// medicines through GET /api/medicines?q= (tenant-scoped and permission-checked on the server),
// debounced, with stale requests cancelled so a slow answer can never replace a newer one.
import { useEffect, useId, useRef, useState } from "react";

export type PickerBatch = { id: number; batchNumber: string; expiryDate: string; quantity: number; purchaseRate?: number | null; sellingRate: number; mrp?: number | null };
export type PickerMedicine = {
  id: number;
  name: string;
  sku?: string | null;
  genericName?: string | null;
  strength?: string | null;
  dosageForm?: string | null;
  unit?: string | null;
  vatExempt?: boolean | null;
  batches?: PickerBatch[];
};

const MIN_CHARS = 2;
const SHOW = 12;

export default function MedicinePicker({
  onSelect,
  disabled,
  label = "Add a medicine",
  placeholder = "Type a name, generic name, SKU or batch number",
  autoFocus,
}: {
  onSelect: (m: PickerMedicine) => void;
  disabled?: boolean;
  label?: string;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const uid = useId();
  const listId = `${uid}-list`;
  const [q, setQ] = useState("");
  const [results, setResults] = useState<PickerMedicine[]>([]);
  const [total, setTotal] = useState(0);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [searched, setSearched] = useState("");
  const wrap = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const term = q.trim();
    if (term.length < MIN_CHARS) {
      setResults([]);
      setTotal(0);
      setLoading(false);
      setError("");
      setSearched("");
      return;
    }
    const ctl = new AbortController();
    setLoading(true);
    const t = setTimeout(async () => {
      try {
        const r = await fetch(`/api/medicines?q=${encodeURIComponent(term)}`, { signal: ctl.signal });
        const j = await r.json().catch(() => null);
        if (ctl.signal.aborted) return;
        if (!r.ok || !Array.isArray(j)) {
          setError((j && j.error) || "Could not search medicines. Check your connection and try again.");
          setResults([]);
          setTotal(0);
        } else {
          const lower = term.toLowerCase();
          // names that start with what was typed first, then the rest (server order is by name)
          const sorted = [...(j as PickerMedicine[])].sort((a, b) => Number(b.name.toLowerCase().startsWith(lower)) - Number(a.name.toLowerCase().startsWith(lower)));
          setError("");
          setTotal(sorted.length);
          setResults(sorted.slice(0, SHOW));
          setActive(0);
        }
        setSearched(term);
        setLoading(false);
      } catch (e) {
        if ((e as Error).name === "AbortError") return;
        setError("Could not search medicines. Check your connection and try again.");
        setResults([]);
        setLoading(false);
      }
    }, 250);
    return () => {
      clearTimeout(t);
      ctl.abort();
    };
  }, [q]);

  function choose(m: PickerMedicine) {
    onSelect(m);
    setQ("");
    setResults([]);
    setOpen(false);
    input.current?.focus();
  }

  function onKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive((a) => Math.min(a + 1, Math.max(results.length - 1, 0)));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((a) => Math.max(a - 1, 0));
    } else if (e.key === "Enter") {
      if (open && results[active]) {
        e.preventDefault();
        choose(results[active]);
      }
    } else if (e.key === "Escape") {
      if (open) {
        e.stopPropagation(); // closes the list, not the dialog around it
        setOpen(false);
      }
    }
  }

  const term = q.trim();
  const showList = open && term.length >= MIN_CHARS;
  const stockOf = (m: PickerMedicine) => (m.batches ?? []).reduce((s, b) => s + b.quantity, 0);

  return (
    <div className="picker" ref={wrap} onBlur={(e) => { if (!wrap.current?.contains(e.relatedTarget as Node)) setOpen(false); }}>
      <label>
        {label}
        <input
          ref={input}
          role="combobox"
          aria-expanded={showList}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={showList && results[active] ? `${uid}-opt-${results[active].id}` : undefined}
          autoComplete="off"
          autoFocus={autoFocus}
          disabled={disabled}
          placeholder={placeholder}
          value={q}
          onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onFocus={() => setOpen(true)}
          onKeyDown={onKey}
          data-testid="medicine-picker-input"
        />
      </label>
      <div aria-live="polite" className="muted" style={{ minHeight: 0 }}>
        {term.length > 0 && term.length < MIN_CHARS ? `Type at least ${MIN_CHARS} letters to search` : loading ? "Searching…" : ""}
      </div>
      {showList && (
        <ul id={listId} role="listbox" className="pickerList" aria-label="Matching medicines" data-testid="medicine-picker-list">
          {error && <li className="pickerEmpty" role="alert">{error}</li>}
          {!error && !loading && searched === term && results.length === 0 && <li className="pickerEmpty">No active medicine matches “{term}”. Add new medicines from the Medicines page first.</li>}
          {results.map((m, i) => (
            <li
              key={m.id}
              id={`${uid}-opt-${m.id}`}
              role="option"
              aria-selected={i === active}
              className="pickerItem"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => choose(m)}
              onMouseEnter={() => setActive(i)}
              data-testid={`picker-option-${m.id}`}
            >
              <b>{m.name}{m.strength ? ` ${m.strength}` : ""}{m.dosageForm ? ` · ${m.dosageForm}` : ""}</b>
              <span className="pickerMeta">
                {m.genericName && <span>{m.genericName}</span>}
                {m.sku && <span>{m.sku}</span>}
                <span>{stockOf(m)} in stock</span>
                {m.batches && m.batches.length > 0 && <span>{m.batches.length} batch{m.batches.length > 1 ? "es" : ""}</span>}
                {m.vatExempt == null && <span style={{ color: "#b54708" }}>VAT not classified</span>}
              </span>
            </li>
          ))}
          {!error && total > SHOW && <li className="pickerEmpty">Showing {SHOW} of {total} — type more to narrow the list.</li>}
        </ul>
      )}
    </div>
  );
}
