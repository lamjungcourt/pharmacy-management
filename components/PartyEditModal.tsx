"use client";
import { useEffect, useRef, useState } from "react";

// Edit a supplier's or customer's details (name, contacts...). Saves by record id through
// the existing update APIs; balances and history are never changed. Shows server
// validation (e.g. duplicate name) inline, with loading state and Cancel.

type Kind = "supplier" | "customer";
type Field = { key: string; label: string; type?: string; max: number; wide?: boolean; textarea?: boolean };

const FIELDS: Record<Kind, Field[]> = {
  supplier: [
    { key: "name", label: "Supplier name *", max: 200, wide: true },
    { key: "company", label: "Company", max: 200 },
    { key: "contactPerson", label: "Contact person", max: 200 },
    { key: "phone", label: "Phone", type: "tel", max: 50 },
    { key: "email", label: "Email", type: "email", max: 200 },
    { key: "address", label: "Address", max: 500, wide: true },
    { key: "pan", label: "PAN", max: 50 },
    { key: "vatNo", label: "VAT No.", max: 50 },
    { key: "regNo", label: "Registration No.", max: 50 },
    { key: "paymentTerms", label: "Payment terms", max: 200 },
    { key: "notes", label: "Notes", max: 1000, wide: true, textarea: true },
  ],
  customer: [
    { key: "name", label: "Customer name *", max: 200, wide: true },
    { key: "phone", label: "Phone", type: "tel", max: 50 },
    { key: "email", label: "Email", type: "email", max: 200 },
    { key: "address", label: "Address", max: 500, wide: true },
    { key: "panVat", label: "PAN / VAT No.", max: 50 },
  ],
};

export default function PartyEditModal({
  kind,
  record,
  onClose,
  onSaved,
}: {
  kind: Kind;
  record: Record<string, unknown> & { id: number; name: string };
  onClose: () => void;
  onSaved: (updated: Record<string, unknown> & { id: number; name: string }) => void;
}) {
  const fields = FIELDS[kind];
  const [form, setForm] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, record[f.key] == null ? "" : String(record[f.key])]))
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !saving && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, saving]);

  const changed = fields.some((f) => (form[f.key] ?? "").trim() !== (record[f.key] == null ? "" : String(record[f.key])).trim());

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    setError("");
    if (!form.name.trim()) { setError("Name is required."); nameRef.current?.focus(); return; }
    if (!changed) { onClose(); return; }
    setSaving(true);
    try {
      const body = Object.fromEntries(fields.map((f) => [f.key, form[f.key].trim()]));
      const r = await fetch(`/api/${kind === "supplier" ? "suppliers" : "customers"}/${record.id}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        setError(j.error ?? "Could not save the changes.");
        if (j.field === "name") nameRef.current?.focus();
        return;
      }
      onSaved(j);
    } catch {
      setError("Could not reach the server. Check the connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  const title = kind === "supplier" ? "Edit supplier" : "Edit customer";
  return (
    <div className="modalBackdrop" role="dialog" aria-modal="true" aria-labelledby="partyEditTitle" onClick={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal" data-testid="party-edit-modal">
        <h2 id="partyEditTitle">{title}</h2>
        <p className="muted" style={{ margin: 0 }}>
          #{record.id} · Changing details does not change balances or past bills, purchases and payments; they show the new name automatically.
        </p>
        <form className="form" onSubmit={save} noValidate>
          <div className="row2 partyEditGrid">
            {fields.map((f) => (
              <label key={f.key} style={f.wide ? { gridColumn: "1 / -1" } : undefined}>
                {f.label}
                {f.textarea ? (
                  <textarea rows={2} maxLength={f.max} value={form[f.key]} onChange={(e) => setForm({ ...form, [f.key]: e.target.value })} disabled={saving} />
                ) : (
                  <input
                    ref={f.key === "name" ? nameRef : undefined}
                    name={f.key}
                    type={f.type ?? "text"}
                    maxLength={f.max}
                    required={f.key === "name"}
                    value={form[f.key]}
                    onChange={(e) => setForm({ ...form, [f.key]: e.target.value })}
                    disabled={saving}
                  />
                )}
              </label>
            ))}
          </div>
          {error && <p className="notice error" role="alert" data-testid="party-edit-error">{error}</p>}
          <div className="formActions">
            <button type="submit" disabled={saving}>{saving ? "Saving…" : "Save changes"}</button>
            <button type="button" className="ghost" onClick={onClose} disabled={saving}>Cancel</button>
          </div>
        </form>
      </div>
      <style>{`@media (max-width: 560px) { .partyEditGrid { grid-template-columns: 1fr !important; } }`}</style>
    </div>
  );
}
