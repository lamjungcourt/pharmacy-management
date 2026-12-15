"use client";
// RC3.2: amend a recorded purchase — add the medicines that were missed, correct or remove lines.
// Steps: 1 Edit -> 2 Review impact (server dry-run) -> 3 Confirm (reason, acknowledgement, and for
// cash purchases the exact cash difference + password) -> Done.
// Every rule is enforced by POST /api/purchases/[id]/amend; this screen explains it and prevents
// mistakes and double submission, it does not replace any server check.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import MedicinePicker, { type PickerMedicine } from "./MedicinePicker";
import PurchaseAmendImpact from "./PurchaseAmendImpact";
import { formatDual } from "@/lib/nepali-date";
import {
  buildOps, describeError, initLines, initTerms, money, newAddDraft, newKey, parseCashInput, usesInvoiceDiscount,
  type AddDraft, type ErrInfo, type LineDraft, type Ops, type Preflight, type PreviewResult, type TermsDraft,
} from "@/lib/purchase-amend-ui";

type Step = "loading" | "blocked" | "edit" | "review" | "done";

async function send(path: string, init?: RequestInit): Promise<{ status: number; body: any }> { // eslint-disable-line @typescript-eslint/no-explicit-any
  try {
    const r = await fetch(path, init);
    return { status: r.status, body: await r.json().catch(() => null) };
  } catch {
    return { status: 0, body: null }; // no answer at all: the caller cannot know whether it was saved
  }
}
const postJson = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export default function PurchaseAmendModal({ purchaseId, onClose, onDone, stacked }: { purchaseId: number; onClose: () => void; onDone: (message: string) => void; stacked?: boolean }) {
  const url = `/api/purchases/${purchaseId}/amend`;
  const [step, setStep] = useState<Step>("loading");
  const [pre, setPre] = useState<Preflight | null>(null);
  const [lines, setLines] = useState<LineDraft[]>([]);
  const [adds, setAdds] = useState<AddDraft[]>([]);
  const [terms, setTerms] = useState<TermsDraft | null>(null);
  const [defaultVat, setDefaultVat] = useState("");
  const [showErrors, setShowErrors] = useState(false);
  const [err, setErr] = useState<ErrInfo | null>(null);
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false); // previewing or saving
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [reason, setReason] = useState("");
  const [acks, setAcks] = useState<string[]>([]);
  const [cashText, setCashText] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErr, setFieldErr] = useState<{ reason?: string; ack?: string; cash?: string; password?: string }>({});
  const [result, setResult] = useState<{ message: string; replayed: boolean } | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const submitting = useRef(false); // synchronous guard: a double click can never send twice
  const keyRef = useRef<string>("");
  const opsRef = useRef<Ops | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const load = useCallback(async (keepDrafts: boolean, message?: string) => {
    const res = await send(url, { cache: "no-store" });
    if (res.status !== 200) {
      setErr(describeError(res.status, res.body));
      setStep("blocked");
      return;
    }
    const p = res.body as Preflight;
    setPre(p);
    if (!keepDrafts) {
      setLines(initLines(p));
      setAdds([]);
      setTerms(initTerms(p));
    } else {
      const ids = new Set(p.lines.map((l) => l.purchaseItemId));
      setLines((cur) => {
        const fresh = initLines(p);
        return fresh.map((f) => cur.find((c) => c.itemId === f.itemId && ids.has(c.itemId)) ?? f);
      });
    }
    if (message) setNotice(message);
    setStep(p.eligible ? "edit" : "blocked");
  }, [url]);

  useEffect(() => { load(false); }, [load]);
  useEffect(() => {
    fetch("/api/settings").then((r) => r.json()).then((s) => { const v = Number(s?.vatRate ?? 0); if (v > 0) setDefaultVat(String(v)); }).catch(() => {});
  }, []);
  useEffect(() => { root.current?.focus(); }, [step]);

  const build = useMemo(() => (pre && terms ? buildOps(pre, lines, adds, terms) : null), [pre, lines, adds, terms]);
  const nameById = useMemo(() => {
    const m: Record<number, string> = {};
    for (const l of pre?.lines ?? []) m[l.medicineId] = l.medicineName;
    for (const a of adds) m[a.medicineId] = a.detail ? `${a.name} ${a.detail}` : a.name;
    return m;
  }, [pre, adds]);
  const dirty = !!build?.changed || reason.trim() !== "";
  const supplierless = !!pre && pre.supplierId == null;
  const invoiceDisc = !!pre && usesInvoiceDiscount(pre);

  function requestClose() {
    if (busy) return;
    if (step === "done") return onClose();
    if (dirty && step !== "blocked" && step !== "loading") return setConfirmDiscard(true);
    onClose();
  }

  const setLine = (id: number, p: Partial<LineDraft["f"]>) => setLines((c) => c.map((l) => (l.itemId === id ? { ...l, f: { ...l.f, ...p } } : l)));
  const toggleRemove = (id: number) => setLines((c) => c.map((l) => (l.itemId === id ? { ...l, removed: !l.removed } : l)));
  const setAdd = (key: string, p: Partial<AddDraft>) => setAdds((c) => c.map((a) => (a.key === key ? { ...a, ...p } : a)));
  const pick = (m: PickerMedicine) => { setNotice(""); setAdds((c) => [...c, newAddDraft(m, defaultVat)]); };

  async function runPreview() {
    if (!pre || !build || busy) return;
    setNotice("");
    setErr(null);
    if (!build.changed) return;
    if (build.errors.length) { setShowErrors(true); return; }
    setBusy(true);
    const res = await send(url, postJson({ dryRun: true, revision: pre.revision, ...build.ops }));
    setBusy(false);
    if (res.status === 200 && res.body?.plan) {
      opsRef.current = build.ops;
      keyRef.current = newKey(); // one key per reviewed plan; reused if the same confirmation is retried
      setPreview(res.body as PreviewResult);
      setAcks([]); setCashText(""); setPassword(""); setFieldErr({});
      setStep("review");
      return;
    }
    const info = describeError(res.status, res.body);
    if (info.kind === "stale") return load(true, info.message);
    setErr(info);
  }

  async function confirm() {
    if (!pre || !preview || !opsRef.current || submitting.current) return;
    const plan = preview.plan;
    const fe: typeof fieldErr = {};
    if (reason.trim().length < 5) fe.reason = "Write the reason for this amendment (at least 5 characters).";
    if (plan.requiredAcknowledgements.some((a) => !acks.includes(a))) fe.ack = "Tick the box to confirm you have reviewed these changes.";
    let cash: { confirmedDifference: number; password: string } | undefined;
    if (plan.cash.required) {
      const typed = parseCashInput(cashText);
      if (typed == null) fe.cash = "Type the exact cash difference, for example 250.00 (paid more) or -250.00 (refunded).";
      else if (Math.round(typed * 100) !== Math.round(plan.cash.expectedDifference * 100)) fe.cash = `That is not the amount of this change. The invoice changes by exactly ${plan.cash.expectedDifference.toFixed(2)}.`;
      if (!password) fe.password = "Enter your password to confirm a cash purchase change.";
      if (typed != null && password) cash = { confirmedDifference: typed, password };
    }
    setFieldErr(fe);
    if (Object.keys(fe).length) return;

    submitting.current = true;
    setBusy(true);
    setErr(null);
    const body = { dryRun: false, revision: preview.revision, impactToken: preview.impactToken, reason: reason.trim(), idempotencyKey: keyRef.current, acknowledgements: acks, ...opsRef.current, ...(cash ? { cash } : {}) };
    const res = await send(url, postJson(body));
    submitting.current = false;
    setBusy(false);
    setPassword(""); // the password is never kept in the screen after an attempt
    if (res.status === 200 && res.body?.ok) {
      const s = res.body.summary as { purchaseRef?: string; totalBefore?: number; totalAfter?: number } | null;
      const replayed = !!res.body.replayed;
      setResult({
        replayed,
        message: replayed
          ? "This amendment had already been saved earlier — nothing was applied twice."
          : `✅ Purchase ${s?.purchaseRef ?? `#${purchaseId}`} amended: total Rs. ${money(s?.totalBefore)} → Rs. ${money(s?.totalAfter)}. Stock and supplier balance updated; the change is recorded in the audit history.`,
      });
      setStep("done");
      return;
    }
    const info = describeError(res.status, res.body);
    if (info.kind === "stale") { setPreview(null); return load(true, info.message); }
    if (info.kind === "auth") return setFieldErr({ password: info.message });
    if (info.kind === "cash") return setFieldErr({ cash: info.message });
    if (info.kind === "ack") return setFieldErr({ ack: info.message });
    setErr(info);
  }

  // ------------------------------------------------------------------ render
  const title = "Amend purchase items";
  const stepNo = step === "review" ? 2 : step === "done" ? 3 : 1;
  const frame = (children: React.ReactNode) => (
    <div className={`modalBackdrop noprint${stacked ? " stacked" : ""}`} role="dialog" aria-modal="true" aria-label={title} data-testid="purchase-amend-modal" onClick={(e) => e.target === e.currentTarget && requestClose()}>
      <div className="modal amendModal" ref={root} tabIndex={-1} onKeyDown={(e) => { if (e.key === "Escape") requestClose(); }}>
        <div className="amendHead">
          <div>
            <h2>{title}{pre ? ` — ${pre.invoiceNo ? `invoice ${pre.invoiceNo}` : `#${pre.purchaseId}`}` : ""}</h2>
            <ol className="amendSteps" aria-label="Progress">
              <li className={stepNo === 1 ? "on" : "done"}>1 Edit</li>
              <li className={stepNo === 2 ? "on" : stepNo > 2 ? "done" : undefined}>2 Review impact and confirm</li>
              <li className={stepNo === 3 ? "on" : undefined}>3 Done</li>
            </ol>
          </div>
          {step !== "done" && <button type="button" className="ghost" onClick={requestClose} disabled={busy}>Close</button>}
        </div>
        {confirmDiscard && (
          <div className="notice error" role="alert" data-testid="discard-bar">
            Discard your changes? Nothing has been saved yet.
            <div className="formActions" style={{ marginTop: 8 }}>
              <button type="button" className="ghost" onClick={() => setConfirmDiscard(false)}>Keep editing</button>
              <button type="button" className="ghost danger" onClick={onClose} data-testid="discard-confirm">Discard changes</button>
            </div>
          </div>
        )}
        {children}
      </div>
    </div>
  );

  if (step === "loading") return frame(<p>Loading the purchase…</p>);

  if (step === "blocked") {
    return frame(
      <div data-testid="amend-blocked">
        {err && <p className="notice error" role="alert">{err.message}</p>}
        {pre && !pre.eligible && (
          <>
            <p className="notice error" role="alert">This purchase cannot be amended right now:</p>
            <ul>{pre.blockers.map((b) => <li key={b.code} data-testid={`blocker-${b.code}`}>{b.message}</li>)}</ul>
            <p className="muted">You can still correct the notes, credit due date and supplier invoice number from Edit purchase (where the VAT period allows it).</p>
          </>
        )}
        <div className="formActions"><button type="button" onClick={onClose}>Close</button></div>
      </div>
    );
  }

  if (!pre || !terms) return null;

  if (step === "done" && result) {
    return frame(
      <div data-testid="amend-done">
        <p className="notice" role="status">{result.message}</p>
        <div className="formActions"><button type="button" onClick={() => onDone(result.message)} data-testid="amend-done-close">Close and refresh</button></div>
      </div>
    );
  }

  const h = pre.header;
  const facts = (
    <div className="amendFacts">
      <div><small>Supplier</small><b>{pre.supplierName ?? "Cash purchase (no supplier)"}</b></div>
      <div><small>Purchase date</small><b>{formatDual(pre.purchaseDate)}</b></div>
      <div><small>Invoice total</small><b>Rs. {money(h.totalAmount)}</b></div>
      <div><small>Paid</small><b>Rs. {money(h.paidAmount)}</b></div>
      <div><small>{supplierless ? "Still to pay" : "Due to supplier"}</small><b>Rs. {money(h.dueAmount)}</b></div>
    </div>
  );

  // ---------------- step 2
  if (step === "review" && preview) {
    const plan = preview.plan;
    return frame(
      <div data-testid="amend-review">
        {facts}
        <PurchaseAmendImpact plan={plan} nameById={nameById} />
        <section className="amendSection">
          <h3>Confirm</h3>
          {plan.requiredAcknowledgements.includes("LINE_VALUES_CHANGED") && (
            <label className={`ackBox${acks.includes("LINE_VALUES_CHANGED") ? " ok" : ""}`}>
              <input type="checkbox" checked={acks.includes("LINE_VALUES_CHANGED")} disabled={busy} onChange={(e) => setAcks(e.target.checked ? ["LINE_VALUES_CHANGED"] : [])} data-testid="ack-line-values" />
              <span>I have reviewed the existing lines whose discount, VAT, amount or landed cost change because the invoice was recalculated, and I accept those new values.</span>
            </label>
          )}
          {fieldErr.ack && <p className="fieldError" role="alert">{fieldErr.ack}</p>}
          <div className="form" style={{ maxWidth: "none" }}>
            <label>Reason for this amendment (required, kept in the audit history)
              <textarea rows={2} maxLength={500} value={reason} disabled={busy} onChange={(e) => setReason(e.target.value)} data-testid="amend-reason" placeholder="e.g. Two medicines on the supplier bill were not entered" />
            </label>
            {fieldErr.reason && <p className="fieldError" role="alert">{fieldErr.reason}</p>}
            {plan.cash.required && (
              <div className="row2">
                <label>Cash difference you are confirming (Rs.)
                  <input inputMode="decimal" autoComplete="off" value={cashText} disabled={busy} onChange={(e) => setCashText(e.target.value)} data-testid="amend-cash" placeholder={plan.cash.direction === "CASH_REFUNDED" ? "e.g. -250.00 (refund received)" : "e.g. 250.00 (additional cash paid)"} />
                  <span className="muted">Type the amount yourself. + means you paid more cash; − means cash was refunded to you.</span>
                  {fieldErr.cash && <span className="fieldError" role="alert">{fieldErr.cash}</span>}
                </label>
                <label>Your password
                  <input type="password" autoComplete="off" value={password} disabled={busy} onChange={(e) => setPassword(e.target.value)} data-testid="amend-password" />
                  {fieldErr.password && <span className="fieldError" role="alert">{fieldErr.password}</span>}
                </label>
              </div>
            )}
          </div>
        </section>
        {err && (
          <p className="notice error" role="alert" data-testid="amend-error">
            {err.message}
            {err.kind === "retry" && <> <button type="button" className="ghost" onClick={confirm} disabled={busy} data-testid="amend-retry" style={{ marginLeft: 8 }}>Try again</button></>}
          </p>
        )}
        <div className="amendBar">
          <span className="muted">{busy ? "Saving — please wait, do not close this window…" : "Nothing is saved until you press Confirm."}</span>
          <div className="formActions">
            <button type="button" className="ghost" disabled={busy} onClick={() => { setStep("edit"); setErr(null); setPreview(null); }} data-testid="amend-back">Back to edit</button>
            <button type="button" disabled={busy} onClick={confirm} data-testid="amend-confirm">{busy ? "Saving…" : "Confirm amendment"}</button>
          </div>
        </div>
      </div>
    );
  }

  // ---------------- step 1
  const rowErrs = (key: string) => (showErrors ? build?.rowErrors[key] ?? [] : []);
  const removedCount = lines.filter((l) => l.removed).length;
  return frame(
    <div data-testid="amend-edit">
      {facts}
      <p className="muted">The supplier invoice number{pre.invoiceNo ? ` (${pre.invoiceNo})` : ""} and the invoice reference stay as they are. Lines you do not touch are not changed, and neither is their stock.</p>
      {pre.supplierAdvance && pre.supplierAdvance.unappliedCredit > 0 && (
        <p className="notice warn" role="note" data-testid="advance-note">
          This supplier has an unapplied advance of Rs. {money(pre.supplierAdvance.unappliedCredit)}. An amendment never uses a supplier advance, so it cannot raise this invoice’s total while the advance is unapplied. Record the extra medicines as a new purchase instead, or amend without raising the total.
        </p>
      )}
      {supplierless && <p className="notice" role="note">Cash purchase: to save an amendment you will confirm the exact cash difference and enter your password.</p>}
      {notice && <p className="notice warn" role="alert" data-testid="amend-notice">{notice}</p>}
      {err && <p className="notice error" role="alert" data-testid="amend-error">{err.message}</p>}

      <section className="amendSection">
        <h3>Add missing medicines</h3>
        <MedicinePicker onSelect={pick} autoFocus />
        {adds.length > 0 && (
          <div style={{ overflowX: "auto", marginTop: 10 }}>
            <table className="amendTable" data-testid="add-table">
              <thead><tr><th>Medicine</th><th>Batch no.</th><th>Expiry</th><th>Qty</th><th>Free</th><th>Buy</th><th>Sell</th><th>MRP</th><th>VAT %</th>{!invoiceDisc && <th>Disc.</th>}<th /></tr></thead>
              <tbody>
                {adds.map((a, i) => (
                  <tr key={a.key} className="addedRow" data-testid={`add-row-${i}`}>
                    <td className="wrap">
                      <b>{a.name}</b>{a.detail && <div className="muted">{a.detail}</div>}
                      {a.vatExempt == null && <div className="muted" style={{ color: "#b54708" }}>VAT not classified — treated as no VAT</div>}
                      {a.batches.length > 0 && (
                        <div>
                          <span className="muted">Existing batches (tap to join one): </span>
                          {a.batches.slice(0, 6).map((b) => (
                            <button type="button" key={b.batchNumber} className="chipBtn" onClick={() => setAdd(a.key, { batchNumber: b.batchNumber, expiryDate: b.expiryDate })}>{b.batchNumber} · {b.quantity} left</button>
                          ))}
                        </div>
                      )}
                      {rowErrs(`add-${a.key}`).map((m, k) => <p key={k} className="fieldError" role="alert">{m}</p>)}
                    </td>
                    <td><input aria-label={`Batch number for new line ${a.name}`} value={a.batchNumber} maxLength={100} onChange={(e) => setAdd(a.key, { batchNumber: e.target.value })} style={{ minWidth: 90 }} /></td>
                    <td><input aria-label={`Expiry date for new line ${a.name}`} className="date" type="date" value={a.expiryDate} onChange={(e) => setAdd(a.key, { expiryDate: e.target.value })} /></td>
                    <td><input aria-label={`Quantity for new line ${a.name}`} className="qty" inputMode="numeric" value={a.quantity} onChange={(e) => setAdd(a.key, { quantity: e.target.value })} /></td>
                    <td><input aria-label={`Free quantity for new line ${a.name}`} className="qty" inputMode="numeric" value={a.freeQuantity} onChange={(e) => setAdd(a.key, { freeQuantity: e.target.value })} /></td>
                    <td><input aria-label={`Buying rate for new line ${a.name}`} className="qty" inputMode="decimal" value={a.purchaseRate} onChange={(e) => setAdd(a.key, { purchaseRate: e.target.value })} /></td>
                    <td><input aria-label={`Selling rate for new line ${a.name}`} className="qty" inputMode="decimal" value={a.sellingRate} onChange={(e) => setAdd(a.key, { sellingRate: e.target.value })} /></td>
                    <td><input aria-label={`MRP for new line ${a.name}`} className="qty" inputMode="decimal" value={a.mrp} onChange={(e) => setAdd(a.key, { mrp: e.target.value })} /></td>
                    <td><input aria-label={`VAT percent for new line ${a.name}`} className="qty" inputMode="decimal" value={a.vatPercent} onChange={(e) => setAdd(a.key, { vatPercent: e.target.value })} /></td>
                    {!invoiceDisc && <td><input aria-label={`Discount for new line ${a.name}`} className="qty" inputMode="decimal" value={a.discount} onChange={(e) => setAdd(a.key, { discount: e.target.value })} /></td>}
                    <td><button type="button" className="ghost danger" onClick={() => setAdds((c) => c.filter((x) => x.key !== a.key))} aria-label={`Remove new line ${a.name}`}>Remove</button></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className="amendSection">
        <h3>Medicines on this invoice <span className="muted">(change a value to edit a line; Remove takes the line off the invoice)</span></h3>
        <div style={{ overflowX: "auto" }}>
          <table className="amendTable" data-testid="lines-table">
            <thead><tr><th>Medicine</th><th>Batch</th><th>Expiry</th><th>Qty</th><th>Free</th><th>Buy</th><th>Sell</th><th>MRP</th><th>VAT %</th>{!invoiceDisc && <th>Disc.</th>}<th className="num">Amount</th><th /></tr></thead>
            <tbody>
              {pre.lines.map((l) => {
                const d = lines.find((x) => x.itemId === l.purchaseItemId);
                if (!d) return null;
                const dis = d.removed || busy;
                const f = d.f;
                const lineKey = `line-${l.purchaseItemId}`;
                return (
                  <tr key={l.purchaseItemId} className={d.removed ? "removedRow" : undefined} data-testid={`line-row-${l.purchaseItemId}`}>
                    <td className="wrap">
                      <b>{l.medicineName}</b>
                      <div className="muted">{l.batchQuantity} in stock (this batch)</div>
                      {rowErrs(lineKey).map((m, k) => <p key={k} className="fieldError" role="alert">{m}</p>)}
                    </td>
                    <td>{l.batchNumber}</td>
                    <td><input aria-label={`Expiry date for ${l.medicineName}`} className="date" type="date" disabled={dis} value={f.expiryDate} onChange={(e) => setLine(l.purchaseItemId, { expiryDate: e.target.value })} /></td>
                    <td><input aria-label={`Quantity for ${l.medicineName}`} className="qty" inputMode="numeric" disabled={dis} value={f.quantity} onChange={(e) => setLine(l.purchaseItemId, { quantity: e.target.value })} /></td>
                    <td><input aria-label={`Free quantity for ${l.medicineName}`} className="qty" inputMode="numeric" disabled={dis} value={f.freeQuantity} onChange={(e) => setLine(l.purchaseItemId, { freeQuantity: e.target.value })} /></td>
                    <td><input aria-label={`Buying rate for ${l.medicineName}`} className="qty" inputMode="decimal" disabled={dis} value={f.purchaseRate} onChange={(e) => setLine(l.purchaseItemId, { purchaseRate: e.target.value })} /></td>
                    <td><input aria-label={`Selling rate for ${l.medicineName}`} className="qty" inputMode="decimal" disabled={dis} value={f.sellingRate} onChange={(e) => setLine(l.purchaseItemId, { sellingRate: e.target.value })} /></td>
                    <td><input aria-label={`MRP for ${l.medicineName}`} className="qty" inputMode="decimal" disabled={dis} value={f.mrp} onChange={(e) => setLine(l.purchaseItemId, { mrp: e.target.value })} /></td>
                    <td><input aria-label={`VAT percent for ${l.medicineName}`} className="qty" inputMode="decimal" disabled={dis} placeholder={l.vatRate == null && l.vat > 0 ? `amt ${l.vat}` : "0"} value={f.vatPercent} onChange={(e) => setLine(l.purchaseItemId, { vatPercent: e.target.value })} /></td>
                    {!invoiceDisc && <td><input aria-label={`Discount for ${l.medicineName}`} className="qty" inputMode="decimal" disabled={dis} value={f.discount} onChange={(e) => setLine(l.purchaseItemId, { discount: e.target.value })} /></td>}
                    <td className="num keep">{money(l.amount)}</td>
                    <td className="keep">
                      {d.removed
                        ? <button type="button" className="ghost" onClick={() => toggleRemove(l.purchaseItemId)} disabled={busy} aria-label={`Keep ${l.medicineName}`}>Keep</button>
                        : <button type="button" className="ghost danger" onClick={() => toggleRemove(l.purchaseItemId)} disabled={busy || !l.removable} title={l.removableReason ?? undefined} aria-label={`Remove ${l.medicineName}`}>Remove</button>}
                      {!l.removable && l.removableReason && !d.removed && <div className="muted" style={{ maxWidth: 160 }}>{l.removableReason}</div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>

      <details className="amendSection" data-testid="terms-details">
        <summary><b>Invoice discount, landed charges and rounding</b> <span className="muted">(optional — changing these recalculates every line)</span></summary>
        <div className="row2" style={{ marginTop: 10 }}>
          <label>Landed charges (freight, handling)<input inputMode="decimal" value={terms.landedCharges} disabled={busy} onChange={(e) => setTerms({ ...terms, landedCharges: e.target.value })} aria-label="Landed charges" /></label>
          <label>Invoice-level discount
            <span style={{ display: "flex", gap: 8 }}>
              <select value={terms.discountMode} disabled={busy} onChange={(e) => setTerms({ ...terms, discountMode: e.target.value as TermsDraft["discountMode"] })} aria-label="Invoice discount type" style={{ maxWidth: 130 }}>
                <option value="none">None</option><option value="percent">Percent</option><option value="amount">Amount</option>
              </select>
              <input inputMode="decimal" value={terms.discountValue} disabled={busy || terms.discountMode === "none"} onChange={(e) => setTerms({ ...terms, discountValue: e.target.value })} aria-label="Invoice discount value" />
            </span>
          </label>
        </div>
        <label style={{ display: "flex", gap: 6, alignItems: "center", fontWeight: 400, marginTop: 8 }}>
          <input type="checkbox" style={{ width: "auto" }} checked={terms.roundOff} disabled={busy} onChange={(e) => setTerms({ ...terms, roundOff: e.target.checked })} /> Round the invoice total to the nearest rupee
        </label>
      </details>

      {showErrors && build && build.errors.length > 0 && (
        <div className="notice error" role="alert" data-testid="amend-errors">
          Please fix these before reviewing:
          <ul style={{ margin: "4px 0 0", paddingLeft: 18 }}>{[...new Set(build.errors)].map((m, i) => <li key={i}>{m}</li>)}</ul>
        </div>
      )}

      <div className="amendBar">
        <span className="muted" data-testid="amend-summary">
          {build?.changed ? `${build.summary.added} to add · ${build.summary.edited} to change · ${build.summary.removed} to remove${build.summary.termsChanged ? " · invoice terms changed" : ""}` : "No changes yet"}
          {removedCount > 0 && lines.length === removedCount && adds.length === 0 ? " — an invoice must keep at least one line" : ""}
        </span>
        <div className="formActions">
          <button type="button" className="ghost" onClick={requestClose} disabled={busy}>Cancel</button>
          <button type="button" onClick={runPreview} disabled={busy || !build?.changed} data-testid="amend-review-btn">{busy ? "Calculating…" : "Review impact"}</button>
        </div>
      </div>
    </div>
  );
}
