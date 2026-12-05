"use client";
import { useEffect, useRef, useState } from "react";

type Profile = {
  name?: string;
  panVat?: string;
  regNo?: string;
  email?: string;
  phone?: string;
  address?: string;
  logoUrl?: string;
  vatRate?: number | string;
  vatPricingMode?: "EXCLUSIVE" | "INCLUSIVE";
  enforceMrpCeiling?: boolean;
  unclassifiedVatRule?: "BLOCK" | "TAXABLE" | "EXEMPT";
  unclassifiedMedicines?: number;
  allowExpiredSales?: boolean;
};

const MAX_LOGO_MB = 5;

export default function Settings() {
  const [s, setS] = useState<Profile>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch("/api/settings")
      .then((r) => r.json())
      .then((j) => setS(j ?? {}))
      .finally(() => setLoading(false));
  }, []);

  function set<K extends keyof Profile>(k: K, v: Profile[K]) {
    setS((prev) => ({ ...prev, [k]: v }));
    setNotice("");
  }

  function onLogoPick(file: File | undefined | null) {
    if (!file) return;
    setError("");
    if (!file.type.startsWith("image/")) {
      setError("Please choose an image file (PNG, JPG, WEBP or SVG).");
      return;
    }
    if (file.size > MAX_LOGO_MB * 1024 * 1024) {
      setError(`Logo image is too large. Please choose one under ${MAX_LOGO_MB}MB.`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => set("logoUrl", String(reader.result));
    reader.onerror = () => setError("Could not read that image, please try another file.");
    reader.readAsDataURL(file);
  }

  async function save() {
    if (!s.name || !s.name.trim()) {
      setError("Pharmacy name is required.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const res = await fetch("/api/settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...s,
          vatRate: Number(s.vatRate ?? 0),
          vatPricingMode: s.vatPricingMode ?? "EXCLUSIVE",
          enforceMrpCeiling: s.enforceMrpCeiling !== false,
          unclassifiedVatRule: s.unclassifiedVatRule ?? "BLOCK",
          allowExpiredSales: Boolean(s.allowExpiredSales),
        }),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(j.error ?? "Could not save profile");
      setS(j);
      setNotice("Profile saved successfully.");
    } catch (e: any) {
      setError(e.message ?? "Could not save profile");
    } finally {
      setSaving(false);
    }
  }

  if (loading) return <section><p>Loading profile…</p></section>;

  return (
    <section>
      <h1>Pharmacy Profile</h1>

      <div className="panel profileHeader">
        <div
          className="logoDrop"
          onClick={() => fileRef.current?.click()}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            onLogoPick(e.dataTransfer.files?.[0]);
          }}
        >
          {s.logoUrl ? (
            <img src={s.logoUrl} alt="Pharmacy logo" />
          ) : (
            <span className="logoDropHint">🏥<br />Click or drop logo</span>
          )}
        </div>
        <input
          ref={fileRef}
          type="file"
          accept="image/png,image/jpeg,image/webp,image/svg+xml"
          style={{ display: "none" }}
          onChange={(e) => onLogoPick(e.target.files?.[0])}
        />
        <div className="profileHeaderInfo">
          <h2>{s.name || "My Pharmacy"}</h2>
          <p>{s.panVat ? `PAN/VAT: ${s.panVat}` : "Add your PAN/VAT number below"}</p>
          <div className="formActions">
            <button type="button" onClick={() => fileRef.current?.click()}>
              {s.logoUrl ? "Change Logo" : "Upload Logo"}
            </button>
            {s.logoUrl && (
              <button type="button" className="ghost danger" onClick={() => set("logoUrl", "")}>
                Remove Logo
              </button>
            )}
          </div>
        </div>
      </div>

      <div className="panel form" style={{ marginTop: 20 }}>
        <label>
          Pharmacy Name
          <input value={s.name ?? ""} onChange={(e) => set("name", e.target.value)} placeholder="e.g. City Pharmacy" />
        </label>
        <label>
          PAN / VAT Number
          <input value={s.panVat ?? ""} onChange={(e) => set("panVat", e.target.value)} placeholder="e.g. 123456789" />
        </label>
        <label>
          Registration No.
          <input value={s.regNo ?? ""} onChange={(e) => set("regNo", e.target.value)} placeholder="Pharmacy license / registration number" />
        </label>
        <label>
          Email
          <input value={s.email ?? ""} onChange={(e) => set("email", e.target.value)} placeholder="contact@pharmacy.com" />
        </label>
        <label>
          Phone
          <input value={s.phone ?? ""} onChange={(e) => set("phone", e.target.value)} placeholder="98XXXXXXXX" />
        </label>
        <label>
          Address
          <input value={s.address ?? ""} onChange={(e) => set("address", e.target.value)} placeholder="Street, City" />
        </label>
        <label>
          VAT Rate (%) — optional; 0 = no VAT. Cashiers can also untick VAT on any bill.
          <input
            type="number"
            min="0"
            max="100"
            step="0.01"
            value={s.vatRate ?? 0}
            onChange={(e) => set("vatRate", e.target.value as any)}
          />
        </label>
        <label>
          Selling prices and VAT
          <select value={s.vatPricingMode ?? "EXCLUSIVE"} onChange={(e) => set("vatPricingMode", e.target.value as any)} data-testid="vat-mode">
            <option value="EXCLUSIVE">VAT is added on top of the selling price (VAT-exclusive)</option>
            <option value="INCLUSIVE">Selling prices already include VAT (VAT-inclusive)</option>
          </select>
          <small className="muted" style={{ display: "block", fontWeight: 400 }}>
            Applies to new bills only — every bill keeps the VAT rate and method it was made with. Mark individual medicines as VAT-exempt on the Medicines page.
          </small>
        </label>
        <label>
          Medicines without a VAT classification
          <select value={s.unclassifiedVatRule ?? "BLOCK"} onChange={(e) => set("unclassifiedVatRule", e.target.value as any)} data-testid="unclassified-rule">
            <option value="BLOCK">Refuse to sell them on a VAT bill until they are classified (recommended)</option>
            <option value="TAXABLE">Charge VAT on them (treat as VAT applicable)</option>
            <option value="EXEMPT">Charge no VAT on them (treat as VAT exempt)</option>
          </select>
          <small className="muted" style={{ display: "block", fontWeight: 400 }}>
            {typeof s.unclassifiedMedicines === "number" && s.unclassifiedMedicines > 0
              ? <>⚠️ {s.unclassifiedMedicines} medicine(s) are not classified yet — {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- full load so the Medicines page reads its ?vat filter */}
                <a href="/medicines?vat=unclassified">classify them on the Medicines page</a>.</>
              : "All active medicines have a VAT classification."}{" "}
            Bills without VAT are never blocked. Each bill records the VAT class it was sold with.
          </small>
        </label>
        <label>
          <input
            type="checkbox"
            checked={s.enforceMrpCeiling !== false}
            onChange={(e) => set("enforceMrpCeiling", e.target.checked)}
            data-testid="mrp-ceiling"
          />{" "}
          Enforce the MRP ceiling (never sell or price above the MRP printed on the pack)
        </label>
        <label>
          <input
            type="checkbox"
            checked={!!s.allowExpiredSales}
            onChange={(e) => set("allowExpiredSales", e.target.checked)}
          />{" "}
          Allow expired medicines to be sold
        </label>

        {error && <p className="notice error">{error}</p>}
        {notice && <p className="notice">{notice}</p>}

        <button onClick={save} disabled={saving}>
          {saving ? "Saving…" : "Save Profile"}
        </button>
      </div>

      <PaymentQrPanel />
      {/* Demo-data clearing exists only on development/test installations; the server
          refuses it in production for everyone (lib/demo-tools.ts). */}
      {process.env.NODE_ENV !== "production" && <DangerZone />}
    </section>
  );
}

function DangerZone() {
  const [confirmText, setConfirmText] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const [err, setErr] = useState("");

  async function runReset() {
    if (confirmText !== "RESET") return;
    if (!confirm("This permanently deletes ALL medicines, batches, suppliers, customers, purchases, sales and returns, and every user account except the protected admin. This cannot be undone. Continue?")) {
      return;
    }
    setBusy(true);
    setErr("");
    setResult("");
    try {
      const r = await fetch("/api/reset", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: confirmText }),
      });
      const j = await r.json();
      if (!r.ok) {
        setErr(j.error ?? "Could not reset the data.");
        return;
      }
      const d = j.removed;
      setResult(
        `Done. Removed ${d.medicineCount} medicine(s), ${d.supplierCount} supplier(s), ${d.customerCount} customer(s), ` +
        `${d.saleCount} sale(s), ${d.purchaseCount} purchase(s), and ${d.userCount} user account(s). ` +
        `The pharmacy profile and the protected admin account were kept.`
      );
      setConfirmText("");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel" style={{ borderColor: "#e5484d", marginTop: 24 }}>
      <h2 style={{ color: "#c0392b" }}>⚠️ Danger Zone — Clear Demo Data</h2>
      <p style={{ fontSize: 14, color: "#555" }}>
        Permanently deletes every medicine, batch, supplier, customer, purchase, sale and return, and every
        user account except the protected root admin. Use this to wipe out test/demo data before going live.
        Your pharmacy profile above and the protected admin login are kept. <b>This cannot be undone</b> —
        make a database backup first if you're not sure.
      </p>
      <label>
        Type <code>RESET</code> to confirm
        <input value={confirmText} onChange={(e) => setConfirmText(e.target.value)} placeholder="RESET" />
      </label>
      <button
        className="ghost danger"
        onClick={runReset}
        disabled={confirmText !== "RESET" || busy}
        style={{ marginTop: 10 }}
      >
        {busy ? "Clearing…" : "🧹 Clear all medicines, parties & non-root users"}
      </button>
      {err && <p className="notice error">{err}</p>}
      {result && <p className="notice">{result}</p>}
    </div>
  );
}

// Payment QR code printed on every bill. Saved immediately on upload (separately from
// the profile form), stored permanently on the pharmacy record.
function PaymentQrPanel() {
  const [qr, setQr] = useState<string | null>(null);
  const [updatedAt, setUpdatedAt] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const qrFileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    fetch("/api/settings/payment-qr")
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j) { setQr(j.qr); setUpdatedAt(j.updatedAt); } })
      .catch(() => {});
  }, []);

  async function upload(file: File | undefined | null) {
    if (!file || busy) return;
    setMsg(null);
    if (file.size > 2 * 1024 * 1024) { setMsg({ ok: false, text: "The QR image is too large (maximum 2 MB)." }); return; }
    const replacing = !!qr;
    if (replacing && !confirm("Replace the current payment QR code? New bills and reprints will show the new QR.")) return;
    setBusy(true);
    try {
      const form = new FormData();
      form.set("file", file);
      const r = await fetch("/api/settings/payment-qr", { method: "POST", body: form });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg({ ok: false, text: j.error ?? "Could not save the QR code." }); return; }
      setQr(j.qr); setUpdatedAt(j.updatedAt);
      setMsg({ ok: true, text: replacing ? "✅ Payment QR replaced. It will print on every bill." : "✅ Payment QR saved. It will print on every bill." });
    } finally {
      setBusy(false);
      if (qrFileRef.current) qrFileRef.current.value = "";
    }
  }

  async function remove() {
    if (!qr || busy || !confirm("Remove the payment QR code? Bills will print without a QR.")) return;
    setBusy(true);
    try {
      const r = await fetch("/api/settings/payment-qr", { method: "DELETE" });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { setMsg({ ok: false, text: j.error ?? "Could not remove the QR code." }); return; }
      setQr(null); setUpdatedAt(null);
      setMsg({ ok: true, text: "Payment QR removed. Bills print without a QR." });
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="panel" style={{ marginTop: 20 }} data-testid="payment-qr-panel">
      <h2 style={{ marginTop: 0 }}>Payment QR code</h2>
      <p className="muted" style={{ marginTop: -6 }}>
        Upload your official payment QR (eSewa, Khalti, Fonepay or bank). It is printed on every bill, including reprints.
        PNG, JPEG or WebP, up to 2 MB.
      </p>
      <div style={{ display: "flex", gap: 20, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ width: 160, height: 160, border: "1px dashed #ccd4df", borderRadius: 10, display: "grid", placeItems: "center", background: "white" }}>
          {qr ? <img src={qr} alt="Payment QR code" data-testid="payment-qr-preview" style={{ maxWidth: 150, maxHeight: 150 }} /> : <span className="muted">No QR uploaded</span>}
        </div>
        <div>
          <div className="formActions" style={{ marginTop: 0 }}>
            <button type="button" disabled={busy} onClick={() => qrFileRef.current?.click()}>{busy ? "Saving…" : qr ? "Replace QR" : "Upload QR"}</button>
            {qr && <button type="button" className="ghost danger" disabled={busy} onClick={remove}>Remove QR</button>}
          </div>
          {updatedAt && qr && <p className="muted">Last updated: {new Date(updatedAt).toLocaleString()}</p>}
        </div>
      </div>
      <input ref={qrFileRef} type="file" accept="image/png,image/jpeg,image/webp" style={{ display: "none" }} data-testid="payment-qr-input" onChange={(e) => upload(e.target.files?.[0])} />
      {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}
    </div>
  );
}
