"use client";
import { useState } from "react";

/** Confirmation dialog for irreversible actions (voids) that require a written reason. */
export default function ConfirmReasonDialog({
  title,
  message,
  warning,
  confirmLabel = "Confirm",
  onConfirm,
  onClose,
}: {
  title: string;
  message?: React.ReactNode;
  warning?: React.ReactNode;
  confirmLabel?: string;
  onConfirm: (reason: string) => Promise<void>;
  onClose: () => void;
}) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (saving) return;
    if (reason.trim().length < 3) {
      setError("Please give a reason (at least 3 characters).");
      return;
    }
    setSaving(true);
    setError("");
    try {
      await onConfirm(reason.trim());
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  return (
    <div className="modalBackdrop" role="dialog" aria-modal="true" aria-labelledby="confirmTitle" onClick={(e) => e.target === e.currentTarget && !saving && onClose()}>
      <div className="modal">
        <h2 id="confirmTitle">{title}</h2>
        {message && <div className="muted" style={{ marginTop: 6 }}>{message}</div>}
        <form className="form" onSubmit={submit}>
          {warning && <div className="preview warn">{warning}</div>}
          <label>
            Reason
            <textarea rows={3} autoFocus value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
          </label>
          {error && <p className="notice error" style={{ margin: 0 }}>{error}</p>}
          <div className="formActions" style={{ justifyContent: "flex-end" }}>
            <button type="button" className="ghost" onClick={onClose} disabled={saving}>Cancel</button>
            <button type="submit" className="ghost danger" disabled={saving}>{saving ? "Saving…" : confirmLabel}</button>
          </div>
        </form>
      </div>
    </div>
  );
}
