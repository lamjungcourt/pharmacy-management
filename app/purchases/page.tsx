"use client";
import { useEffect, useRef, useState, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import DualDateInput from "@/components/DualDateInput";
import { formatDual, nepalYmd } from "@/lib/nepali-date";
import { allocate } from "@/lib/vat";
import { landedUnitCosts, marginPercent, markupPercent } from "@/lib/pricing";

type Batch = { id: number; batchNumber: string; purchaseRate?: number; sellingRate: number; mrp?: number | null; expiryDate: string; quantity: number };
type Medicine = { id: number; name: string; sku: string; genericName?: string | null; strength?: string | null; vatExempt?: boolean | null; batches: Batch[] };
type Supplier = { id: number; name: string; dueAmount: number; payable: number; advance: number };
type Line = {
  medicineId: string; batchNumber: string; quantity: string; freeQuantity: string;
  purchaseRate: string; sellingRate: string; mrp: string; vat: string; expiryDate: string; ccRate: string;
  /** RC3: VAT % of the line (after discounts). */
  vatPercent: string;
};
type DraftRow = { id: number; version: number; invoiceNo: string | null; supplierName: string | null; lines: number; updatedAt: string; createdBy: string | null; updatedBy: string | null };
type Preview = {
  supplier: string | null; invoiceNo: string | null; paymentType: string; paidAmount: number; warnings: string[];
  lines: { medicine: string; batchNumber: string; expiryDate: string; quantity: number; freeQuantity: number; purchaseRate: number; sellingRate: number; mrp: number | null; discount: number; vatRate: number | null; vat: number; amount: number; landedUnitCost: number; margin: number | null; markup: number | null }[];
  totals: { subtotal: number; discountAmount: number; vatAmount: number; taxableAmount: number; landedCharges: number; roundingAmount: number; totalAmount: number };
};
const FORM_BACKUP = "pms.purchaseForm.v1";
type PurchaseItem = { id: number; quantity: number; freeQuantity: number; purchaseRate: number; amount: number; medicine: { name: string }; batch: { batchNumber: string } };
type Purchase = {
  id: number;
  invoiceNo?: string | null;
  purchaseDate: string;
  totalAmount: number;
  paidAmount: number;
  returnedAmount: number;
  dueAmount: number;
  status: string;
  supplier?: { id: number; name: string } | null;
  items: PurchaseItem[];
};

const emptyLine = (vatPercent = ""): Line => ({ medicineId: "", batchNumber: "", quantity: "", freeQuantity: "0", purchaseRate: "", sellingRate: "", mrp: "", vat: "0", expiryDate: "", ccRate: "", vatPercent });
const todayNepal = () => nepalYmd(new Date());
const newKey = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `k-${Date.now()}-${Math.random().toString(36).slice(2)}`;
const round2 = (n: number) => Math.round(n * 100) / 100;

function PurchasesPageInner() {
  const [meds, setMeds] = useState<Medicine[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [supplierId, setSupplierId] = useState("");
  const [newSupplierName, setNewSupplierName] = useState("");
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [invoiceNo, setInvoiceNo] = useState("");
  const [purchaseDate, setPurchaseDate] = useState(todayNepal);
  const [paymentType, setPaymentType] = useState<"CASH" | "CREDIT">("CASH");
  const [paidDate, setPaidDate] = useState(todayNepal);
  // One discount for the whole invoice (by % or by amount) and rounding to the rupee.
  const [discountMode, setDiscountMode] = useState<"PERCENT" | "AMOUNT">("PERCENT");
  const [discountValue, setDiscountValue] = useState("");
  const [roundOff, setRoundOff] = useState(true);
  const [invoiceFileUrl, setInvoiceFileUrl] = useState("");
  const [invoiceFileName, setInvoiceFileName] = useState("");
  const [fileMsg, setFileMsg] = useState("");
  const searchParams = useSearchParams();
  const [lines, setLines] = useState<Line[]>(() => [emptyLine()]);
  const [paidAmount, setPaidAmount] = useState("");
  const [paymentMethod, setPaymentMethod] = useState("CASH");
  const [paymentReference, setPaymentReference] = useState("");
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [msg, setMsg] = useState("");
  const [saving, setSaving] = useState(false);
  const [lastReceipt, setLastReceipt] = useState<{ id: number; no: string } | null>(null);
  // One key per purchase being entered: a double click or a retried request is recorded once.
  const [idempotencyKey, setIdempotencyKey] = useState(newKey);
  // ---- RC3: drafts, preview, VAT %, landed charges
  const [defaultVat, setDefaultVat] = useState("");
  const [landedCharges, setLandedCharges] = useState("");
  const [draftId, setDraftId] = useState<number | null>(null);
  const [draftVersion, setDraftVersion] = useState(0);
  const [drafts, setDrafts] = useState<DraftRow[]>([]);
  // "Unsaved changes" = the form differs from the last saved / loaded copy (see savedSnap below).
  const [savedSnap, setSavedSnap] = useState("");
  const [draftMsg, setDraftMsg] = useState("");
  const [savingDraft, setSavingDraft] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [backup, setBackup] = useState<Record<string, unknown> | null>(null);
  // Set when the form was just filled by the program (start, resume, reset, save): the next
  // render's form becomes the new "saved" copy.
  const pendingSnap = useRef(true);
  const loadDrafts = () => fetch("/api/purchases/drafts").then((r) => (r.ok ? r.json() : [])).then(setDrafts).catch(() => {});

  const load = () => fetch("/api/purchases").then((r) => r.json()).then(setPurchases);
  const loadSuppliers = () => fetch("/api/suppliers").then((r) => r.json()).then(setSuppliers);

  useEffect(() => {
    fetch("/api/medicines").then((r) => r.json()).then((m) => {
      const list: Medicine[] = m.map((x: any) => ({ id: x.id, name: x.name, sku: x.sku, genericName: x.genericName, strength: x.strength, vatExempt: x.vatExempt ?? null, batches: x.batches ?? [] }));
      setMeds(list);
      const medicineId = searchParams.get("medicineId");
      if (medicineId && list.some((x: Medicine) => String(x.id) === medicineId)) {
        const last = [...(list.find((x) => String(x.id) === medicineId)?.batches ?? [])].sort((a, b) => b.id - a.id)[0];
        const filled = { ...emptyLine(), medicineId, purchaseRate: last?.purchaseRate != null ? String(last.purchaseRate) : "", sellingRate: last ? String(last.sellingRate) : "" };
        setLines((prev) => (prev.length === 1 && !prev[0].medicineId ? [filled] : prev));
      }
    });
    loadSuppliers();
    load();
    loadDrafts();
    fetch("/api/settings").then((r) => r.json()).then((st) => {
      const v = Number(st?.vatRate ?? 0);
      if (v > 0) {
        setDefaultVat(String(v));
      }
    }).catch(() => {});
    // A purchase that was being typed when the browser closed (not yet saved as a draft).
    try {
      const raw = localStorage.getItem(FORM_BACKUP);
      if (raw) setBackup(JSON.parse(raw));
    } catch { /* storage unavailable: nothing to restore */ }
    const supplierId = searchParams.get("supplierId");
    if (supplierId) setSupplierId(supplierId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function updateLine(i: number, patch: Partial<Line>) {
    setLines((prev) => {
      const next = [...prev];
      next[i] = { ...next[i], ...patch };
      return next;
    });
  }

  // Everything already known about a medicine is filled in for you: choosing it fills
  // the last buy / selling price; choosing one of its existing batches also fills the
  // expiry date. You only type what is new on this invoice (quantity, new batch…).
  const latestBatch = (m?: Medicine) => (m?.batches.length ? [...m.batches].sort((a, b) => b.id - a.id)[0] : undefined);
  function chooseMedicine(i: number, medicineId: string, list = meds) {
    if (medicineId === "__new") { setNewMed({ line: i, name: "", genericName: "", strength: "" }); return; }
    const last = latestBatch(list.find((m) => String(m.id) === medicineId));
    const l = lines[i] ?? emptyLine();
    updateLine(i, {
      medicineId,
      purchaseRate: l.purchaseRate || (last?.purchaseRate != null ? String(last.purchaseRate) : ""),
      sellingRate: l.sellingRate || (last ? String(last.sellingRate) : ""),
      mrp: l.mrp || (last?.mrp != null ? String(last.mrp) : ""),
      // VAT % follows the medicine: none for VAT-exempt items, the pharmacy rate otherwise (editable).
      // Unclassified medicines get no default — the person entering the invoice decides.
      vatPercent: list.find((m) => String(m.id) === medicineId)?.vatExempt === false ? defaultVat : "",
    });
  }
  function chooseBatch(i: number, batchNumber: string) {
    const l = lines[i];
    const b = meds.find((m) => String(m.id) === l.medicineId)?.batches.find((x) => x.batchNumber.toLowerCase() === batchNumber.trim().toLowerCase());
    updateLine(i, b
      ? { batchNumber, expiryDate: b.expiryDate.slice(0, 10), purchaseRate: b.purchaseRate != null ? String(b.purchaseRate) : l.purchaseRate, sellingRate: String(b.sellingRate), mrp: b.mrp != null ? String(b.mrp) : l.mrp }
      : { batchNumber });
  }

  const [newMed, setNewMed] = useState<{ line: number; name: string; genericName: string; strength: string } | null>(null);
  async function saveNewMedicine() {
    if (!newMed || !newMed.name.trim()) return;
    setMsg("");
    const r = await fetch("/api/medicines", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: newMed.name, genericName: newMed.genericName, strength: newMed.strength }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setMsg(j.error ?? "Could not add medicine"); return; }
    const added: Medicine = { id: j.id, name: j.name, sku: j.sku, genericName: j.genericName, strength: j.strength, batches: [] };
    const list = [...meds, added].sort((a, b) => a.name.localeCompare(b.name));
    setMeds(list);
    updateLine(newMed.line, { medicineId: String(j.id) });
    setNewMed(null);
  }
  const medLabel = (m: Medicine) => `${m.name}${m.strength && !m.name.includes(m.strength) ? ` ${m.strength}` : ""}${m.genericName ? ` · ${m.genericName}` : ""} (${m.sku})`;

  function fillSampleLine() {
    setMsg("");
    if (!meds.length) {
      setMsg("No medicines yet — add one on the Medicines page first (it has a 🎲 Fill Sample Medicine button too).");
      return;
    }
    const med = meds[Math.floor(Math.random() * meds.length)];
    const stamp = Date.now().toString().slice(-6);
    const purchaseRate = Math.floor(Math.random() * 20) + 5; // Rs. 5–24
    const sellingRate = Math.round(purchaseRate * 1.35);
    const quantity = (Math.floor(Math.random() * 8) + 2) * 10; // 20–90, step 10
    const exp = new Date();
    exp.setDate(exp.getDate() + 365);
    const sample: Line = {
      medicineId: String(med.id),
      batchNumber: `PB-${stamp}`,
      quantity: String(quantity),
      freeQuantity: "0",
      purchaseRate: String(purchaseRate),
      sellingRate: String(sellingRate),
      mrp: "",
      vat: "0",
      vatPercent: med.vatExempt === false ? defaultVat : "",
      ccRate: "",
      expiryDate: exp.toISOString().slice(0, 10),
    };
    const emptyIdx = lines.findIndex((l) => !l.medicineId && !l.batchNumber && !l.quantity);
    if (emptyIdx >= 0) {
      updateLine(emptyIdx, { ...sample, purchaseRate: String(latestBatch(med)?.purchaseRate ?? purchaseRate), sellingRate: String(latestBatch(med)?.sellingRate ?? sellingRate) });
    } else {
      setLines([...lines, sample]);
    }
  }

  // Same arithmetic as the server (lib/purchase-service.ts), in paisa: invoice discount
  // spread over the lines, VAT % charged on each line AFTER its discount share.
  const p2 = (v: string) => Math.round((Number(v) || 0) * 100);
  const grossPs = lines.map((l) => (Number(l.quantity) || 0) * p2(l.purchaseRate));
  const subtotalP = grossPs.reduce((a, b) => a + b, 0);
  const subtotal = subtotalP / 100;
  const dv = Number(discountValue) || 0;
  const discountP = discountMode === "PERCENT" ? Math.round((subtotalP * dv) / 100) : Math.round(dv * 100);
  const discountError =
    dv < 0 ? "Discount cannot be negative" : discountMode === "PERCENT" && dv > 100 ? "Discount % cannot be more than 100" : discountP > subtotalP ? "Discount cannot be more than the subtotal" : "";
  const discShares = allocate(discountError ? 0 : discountP, grossPs);
  const netPs = grossPs.map((g, i) => g - discShares[i]);
  const vatPs = lines.map((l, i) => (l.vatPercent !== "" ? Math.round((netPs[i] * (Number(l.vatPercent) || 0)) / 100) : p2(l.vat)));
  const vatTotal = vatPs.reduce((a, b) => a + b, 0) / 100;
  const landed = landedUnitCosts(netPs.map((n, i) => ({ netExVatP: n, units: (Number(lines[i].quantity) || 0) + (Number(lines[i].freeQuantity) || 0) })), p2(landedCharges));
  const discountTotal = discountError ? 0 : discountP / 100;
  const discountPctShown = subtotalP > 0 ? (discountP / subtotalP) * 100 : 0;
  const linesTotalP = subtotalP - (discountError ? 0 : discountP) + Math.round(vatTotal * 100);
  const roundingP = roundOff ? Math.round(linesTotalP / 100) * 100 - linesTotalP : 0;
  const rounding = roundingP / 100;
  const total = round2((linesTotalP + roundingP) / 100);
  const effectivePaid = paymentType === "CASH" ? total : Number(paidAmount) || 0;
  const selectedSupplier = suppliers.find((s) => String(s.id) === supplierId);
  // Supplier advance is applied automatically to the new purchase (oldest dues first).
  const advanceAvailable = selectedSupplier?.advance ?? 0;
  const advanceToApply = round2(Math.min(advanceAvailable, Math.max(0, total - effectivePaid)));
  const due = round2(Math.max(0, total - effectivePaid - advanceToApply));

  async function addSupplierInline() {
    const name = newSupplierName.trim();
    if (!name) return;
    setMsg("");
    const r = await fetch("/api/suppliers", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name }),
    });
    const j = await r.json();
    if (!r.ok) {
      setMsg(j.error ?? "Could not add vendor");
      return;
    }
    await loadSuppliers();
    setSupplierId(String(j.id));
    setNewSupplierName("");
    setAddingSupplier(false);
  }

  function handleInvoiceFile(file: File | undefined) {
    setFileMsg("");
    if (!file) return;
    if (file.size > 4 * 1024 * 1024) {
      setFileMsg("File is too large — please attach an image/PDF under 4 MB.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setInvoiceFileUrl(String(reader.result));
      setInvoiceFileName(file.name);
    };
    reader.readAsDataURL(file);
  }

  // ---- the request body (same for Finalize, Save Draft and Preview)
  function buildBody(includeIncomplete: boolean) {
    const items = includeIncomplete ? lines.filter((l) => l.medicineId || l.batchNumber || l.quantity) : lines.filter((l) => l.medicineId && l.batchNumber && l.quantity && l.expiryDate);
    const paidNow = paymentType === "CASH" ? total : Number(paidAmount) || 0;
    return {
      supplierId: supplierId || undefined,
      invoiceNo: invoiceNo || undefined,
      purchaseDate,
      paidAmount: paidNow,
      paymentType,
      paymentMethod: paidNow > 0 ? paymentMethod : undefined,
      paymentReference: paidNow > 0 && paymentMethod !== "CASH" && paymentReference ? paymentReference : undefined,
      paidDate: paidNow > 0 ? paidDate : undefined,
      discountPercent: discountMode === "PERCENT" && dv > 0 ? dv : undefined,
      discountAmount: discountMode === "AMOUNT" && dv > 0 ? dv : undefined,
      roundOff,
      landedCharges: landedCharges || undefined,
      invoiceFileUrl: invoiceFileUrl || undefined,
      invoiceFileName: invoiceFileName || undefined,
      items: items.map((l) => ({
        medicineId: l.medicineId,
        batchNumber: l.batchNumber,
        quantity: l.quantity,
        freeQuantity: l.freeQuantity || 0,
        purchaseRate: l.purchaseRate || 0,
        sellingRate: l.sellingRate || l.purchaseRate || 0,
        vat: l.vatPercent !== "" ? 0 : l.vat || 0,
        vatPercent: l.vatPercent === "" ? undefined : l.vatPercent,
        ccRate: l.ccRate === "" ? undefined : l.ccRate,
        mrp: l.mrp === "" ? undefined : l.mrp,
        expiryDate: l.expiryDate,
      })),
    };
  }
  /** Everything typed on the form, so a draft resumes exactly as it was left. */
  function uiState() {
    return { supplierId, invoiceNo, purchaseDate, paymentType, paidDate, discountMode, discountValue, roundOff, landedCharges, invoiceFileUrl, invoiceFileName, lines, paidAmount, paymentMethod, paymentReference };
  }
  function applyUi(u: any) {
    if (!u || typeof u !== "object") return;
    setSupplierId(u.supplierId ?? "");
    setInvoiceNo(u.invoiceNo ?? "");
    setPurchaseDate(u.purchaseDate || todayNepal());
    setPaymentType(u.paymentType === "CREDIT" ? "CREDIT" : "CASH");
    setPaidDate(u.paidDate || todayNepal());
    setDiscountMode(u.discountMode === "AMOUNT" ? "AMOUNT" : "PERCENT");
    setDiscountValue(u.discountValue ?? "");
    setRoundOff(u.roundOff !== false);
    setLandedCharges(u.landedCharges ?? "");
    setInvoiceFileUrl(u.invoiceFileUrl ?? "");
    setInvoiceFileName(u.invoiceFileName ?? "");
    setLines(Array.isArray(u.lines) && u.lines.length ? u.lines.map((l: Partial<Line>) => ({ ...emptyLine(), ...l })) : [emptyLine()]);
    setPaidAmount(u.paidAmount ?? "");
    setPaymentMethod(u.paymentMethod ?? "CASH");
    setPaymentReference(u.paymentReference ?? "");
  }
  /** A draft saved without the screen's own snapshot (e.g. by another tool): rebuild the form from the purchase fields. */
  function uiFromBody(d: any) {
    const str = (v: unknown) => (v === undefined || v === null ? "" : String(v));
    return {
      supplierId: str(d.supplierId), invoiceNo: str(d.invoiceNo), purchaseDate: str(d.purchaseDate), paymentType: d.paymentType, paidDate: str(d.paidDate),
      discountMode: d.discountAmount != null && d.discountPercent == null ? "AMOUNT" : "PERCENT",
      discountValue: str(d.discountPercent ?? d.discountAmount), roundOff: d.roundOff !== false, landedCharges: str(d.landedCharges),
      invoiceFileUrl: str(d.invoiceFileUrl), invoiceFileName: str(d.invoiceFileName), paidAmount: d.paymentType === "CREDIT" ? str(d.paidAmount) : "",
      paymentMethod: d.paymentMethod || "CASH", paymentReference: str(d.paymentReference),
      lines: (Array.isArray(d.items) ? d.items : []).map((l: any) => ({
        medicineId: str(l.medicineId), batchNumber: str(l.batchNumber), quantity: str(l.quantity), freeQuantity: str(l.freeQuantity ?? 0),
        purchaseRate: str(l.purchaseRate), sellingRate: str(l.sellingRate), mrp: str(l.mrp), vat: str(l.vat ?? 0), vatPercent: str(l.vatPercent),
        expiryDate: str(l.expiryDate).slice(0, 10), ccRate: str(l.ccRate),
      })),
    };
  }
  const hasContent = lines.some((l) => l.medicineId || l.batchNumber || l.quantity) || !!invoiceNo || !!supplierId;
  // The attached file itself is large: compare its name only.
  const snapNow = JSON.stringify({ ...uiState(), invoiceFileUrl: invoiceFileName });
  const dirty = snapNow !== savedSnap;
  useEffect(() => {
    if (pendingSnap.current) {
      pendingSnap.current = false;
      setSavedSnap(snapNow);
    }
  });

  function resetForm() {
    pendingSnap.current = true;
    setIdempotencyKey(newKey());
    setLines([emptyLine()]);
    setPaidAmount("");
    setPaymentReference("");
    setInvoiceNo("");
    setSupplierId("");
    setPaymentType("CASH");
    setPurchaseDate(todayNepal());
    setPaidDate(todayNepal());
    setDiscountValue("");
    setLandedCharges("");
    setInvoiceFileUrl("");
    setInvoiceFileName("");
    setDraftId(null);
    setDraftVersion(0);
    setPreview(null);
    try { localStorage.removeItem(FORM_BACKUP); } catch { /* ignore */ }
  }

  // Keep a local copy of the form while typing (restored after a crash / closed tab).
  useEffect(() => {
    if (!dirty || !hasContent) return;
    try { localStorage.setItem(FORM_BACKUP, JSON.stringify({ draftId, ui: uiState(), at: new Date().toISOString() })); } catch { /* full / unavailable */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [snapNow, dirty, hasContent]);

  async function saveDraft(silent = false): Promise<{ id: number; version: number } | null> {
    if (savingDraft) return null;
    setSavingDraft(true);
    if (!silent) setDraftMsg("");
    const snapAtSave = snapNow;
    const data = { ...buildBody(true), _ui: uiState() };
    const r = draftId
      ? await fetch(`/api/purchases/drafts/${draftId}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data, version: draftVersion }) })
      : await fetch("/api/purchases/drafts", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ data }) });
    const j = await r.json().catch(() => ({}));
    setSavingDraft(false);
    if (!r.ok) {
      setDraftMsg(`Draft not saved: ${j.error ?? "please try again"}`);
      return null;
    }
    setDraftId(j.id);
    setDraftVersion(j.version);
    setSavedSnap(snapAtSave);
    setDraftMsg(`💾 Draft #${j.id} saved at ${new Date(j.updatedAt).toLocaleTimeString()}${silent ? " (autosave)" : ""}`);
    try { localStorage.removeItem(FORM_BACKUP); } catch { /* ignore */ }
    loadDrafts();
    return { id: j.id, version: j.version };
  }

  // Autosave every 30 s while there are unsaved changes.
  useEffect(() => {
    if (!dirty || !hasContent) return;
    const t = setTimeout(() => { saveDraft(true); }, 30_000);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dirty, hasContent, snapNow]);

  async function resumeDraft(id: number) {
    if (dirty && hasContent && !window.confirm("Your current purchase has unsaved changes. Open the other draft anyway? (Save Draft first to keep them.)")) return;
    const r = await fetch(`/api/purchases/drafts/${id}`);
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setDraftMsg(j.error ?? "Could not open the draft"); return; }
    pendingSnap.current = true;
    applyUi(j.data?._ui ?? uiFromBody(j.data ?? {}));
    setDraftId(j.id);
    setDraftVersion(j.version);
    setIdempotencyKey(newKey());
    setPreview(null);
    setMsg("");
    setDraftMsg(`✏️ Editing draft #${j.id} (last saved ${new Date(j.updatedAt).toLocaleString()})`);
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function deleteDraftRow(id: number) {
    const reason = window.prompt("Delete this draft? It will be removed from the list (kept in the audit log). Reason (optional):");
    if (reason === null) return;
    const r = await fetch(`/api/purchases/drafts/${id}`, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ reason }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setDraftMsg(j.error ?? "Could not delete the draft"); return; }
    if (id === draftId) resetForm();
    setDraftMsg(`🗑️ Draft #${id} deleted`);
    loadDrafts();
  }

  function newPurchase() {
    if (dirty && hasContent && !window.confirm("Start a new purchase? Unsaved changes on this one will be lost (use Save Draft to keep them).")) return;
    resetForm();
    setMsg("");
    setDraftMsg("");
  }

  function restoreBackup() {
    if (!backup) return;
    applyUi((backup as any).ui);
    const id = Number((backup as any).draftId);
    if (id > 0) {
      fetch(`/api/purchases/drafts/${id}`).then((r) => (r.ok ? r.json() : null)).then((j) => {
        if (j?.status === "DRAFT") { setDraftId(j.id); setDraftVersion(j.version); }
      });
    }
    setBackup(null);
    setDraftMsg("♻️ Unsaved purchase restored — Save Draft or Finalize when ready");
  }

  function clientChecks(): string {
    const items = lines.filter((l) => l.medicineId && l.batchNumber && l.quantity && l.expiryDate);
    if (!items.length) return "Add at least one complete line item (medicine, batch, quantity and expiry)";
    if (paymentType === "CREDIT" && !supplierId) return "Select or add a vendor to record a credit purchase";
    if (paymentType === "CREDIT" && (Number(paidAmount) || 0) > total) return "Amount paid now cannot be more than the net total";
    if (discountError) return discountError;
    return "";
  }

  async function showPreview() {
    setMsg("");
    const err = clientChecks();
    if (err) { setMsg(err); return; }
    const r = await fetch("/api/purchases/preview", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(buildBody(false)) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { setMsg(j.error ?? "Could not preview the invoice"); return; }
    setPreview(j);
  }

  async function submit(e?: React.FormEvent) {
    e?.preventDefault();
    if (saving) return;
    setMsg("");
    setLastReceipt(null);
    const err = clientChecks();
    if (err) { setMsg(err); return; }
    setSaving(true);
    let r: Response;
    if (draftId) {
      // Finalize the draft: save the latest form first, then record it exactly once.
      const saved = dirty ? await saveDraft(true) : { id: draftId, version: draftVersion };
      if (!saved) { setSaving(false); return; }
      r = await fetch(`/api/purchases/drafts/${saved.id}/finalize`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ version: saved.version }) });
    } else {
      r = await fetch("/api/purchases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...buildBody(false), idempotencyKey }) });
    }
    const j = await r.json().catch(() => ({ error: "Purchase failed" }));
    setSaving(false);
    if (!r.ok) {
      // The same key / draft is kept, so retrying after a network error cannot record it twice.
      setMsg(j.error ?? "Purchase failed");
      return;
    }
    setPreview(null);
    setMsg(
      (j.replayed ? "✅ This purchase was already finalized — nothing recorded twice" : "✅ Purchase finalized and stock updated") +
        (j.advanceApplied > 0 ? ` · supplier advance applied: Rs. ${j.advanceApplied.toFixed(2)}` : "") +
        (j.paidNowAppliedToOlderDues > 0 ? ` · Rs. ${j.paidNowAppliedToOlderDues.toFixed(2)} of the amount paid now settled older dues first (FIFO)` : "") +
        (j.paidNowKeptAsAdvance > 0 ? ` · Rs. ${j.paidNowKeptAsAdvance.toFixed(2)} kept as supplier advance` : "") +
        (j.supplierId ? ` · still due on this purchase: Rs. ${j.dueAmount.toFixed(2)}` : "")
    );
    if (j.upfrontPayment) setLastReceipt({ id: j.upfrontPayment.id, no: j.upfrontPayment.paymentNo ?? `#${j.upfrontPayment.id}` });
    resetForm();
    setDraftMsg("");
    load();
    loadSuppliers();
    loadDrafts();
    fetch("/api/medicines").then((r) => r.json()).then((m) => setMeds(m.map((x: any) => ({ id: x.id, name: x.name, sku: x.sku, genericName: x.genericName, strength: x.strength, vatExempt: x.vatExempt ?? null, batches: x.batches ?? [] }))));
  }

  return (
    <section>
      <h1>Purchases (Stock In)</h1>
      <div className="panel">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <h2 style={{ margin: 0 }}>{draftId ? `Purchase draft #${draftId}` : "Record a purchase"}</h2>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            {draftId && <span className="badge warn" data-testid="draft-badge">Draft — stock not updated yet</span>}
            {dirty && hasContent && <span className="muted" style={{ fontSize: 12 }}>unsaved changes</span>}
            <button type="button" className="ghost" onClick={newPurchase} data-testid="new-purchase">＋ New Purchase</button>
          </div>
        </div>
        {backup && !draftId && (
          <p className="notice" data-testid="restore-backup">
            An unsaved purchase from {new Date(String((backup as any).at ?? "")).toLocaleString()} was found on this computer.{" "}
            <button type="button" onClick={restoreBackup}>Restore it</button>{" "}
            <button type="button" className="ghost" onClick={() => { setBackup(null); try { localStorage.removeItem(FORM_BACKUP); } catch { /* ignore */ } }}>Discard</button>
          </p>
        )}
        {draftMsg && <p className="muted" data-testid="draft-msg" style={{ margin: "6px 0" }}>{draftMsg}</p>}
        <form onSubmit={submit}>
          <div className="grid" style={{ gridTemplateColumns: "1fr 1fr 1fr 1.4fr 1fr" }}>
            <label>
              Vendor (Party)
              <select value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>
                <option value="">— None —</option>
                {suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.payable > 0 ? ` (Due Rs. ${s.payable.toFixed(2)})` : s.advance > 0 ? ` (Advance Rs. ${s.advance.toFixed(2)})` : ""}
                  </option>
                ))}
              </select>
              {!addingSupplier ? (
                <button type="button" className="ghost" style={{ marginTop: 6 }} onClick={() => setAddingSupplier(true)}>
                  + Add new vendor
                </button>
              ) : (
                <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                  <input
                    autoFocus
                    placeholder="New vendor name"
                    value={newSupplierName}
                    onChange={(e) => setNewSupplierName(e.target.value)}
                    onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), addSupplierInline())}
                  />
                  <button type="button" onClick={addSupplierInline}>Save</button>
                  <button type="button" className="ghost" onClick={() => { setAddingSupplier(false); setNewSupplierName(""); }}>Cancel</button>
                </div>
              )}
            </label>
            <label>
              Invoice No.
              <input placeholder="e.g. INV-001" value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} />
            </label>
            <label>
              Purchase Date
              <DualDateInput value={purchaseDate} onChange={setPurchaseDate} max={todayNepal()} testId="purchase-date" />
            </label>
            <label>
              Payment Type
              <select value={paymentType} onChange={(e) => setPaymentType(e.target.value as "CASH" | "CREDIT")}>
                <option value="CASH">Cash (paid in full now)</option>
                <option value="CREDIT">Credit (pay vendor later)</option>
              </select>
              {paymentType === "CASH" ? (
                <label style={{ display: "block", marginTop: 6, fontWeight: 400 }}>
                  Cash paid date
                  <DualDateInput value={paidDate} onChange={setPaidDate} max={todayNepal()} testId="paid-date" />
                </label>
              ) : (
                <>
                  <input
                    type="number"
                    min="0"
                    placeholder="Amount paid now (optional, 0 if none)"
                    value={paidAmount}
                    onChange={(e) => setPaidAmount(e.target.value)}
                    style={{ marginTop: 6 }}
                  />
                  {Number(paidAmount) > 0 && (
                    <label style={{ display: "block", marginTop: 6, fontWeight: 400 }}>
                      Date paid
                      <DualDateInput value={paidDate} onChange={setPaidDate} max={todayNepal()} testId="paid-date" />
                    </label>
                  )}
                </>
              )}
              {effectivePaid > 0 && supplierId && (
                <>
                  <label style={{ display: "block", marginTop: 6, fontWeight: 400 }}>
                    Paid by
                    <select value={paymentMethod} onChange={(e) => setPaymentMethod(e.target.value)}>
                      <option value="CASH">Cash</option>
                      <option value="BANK">Bank transfer</option>
                      <option value="CHEQUE">Cheque</option>
                      <option value="WALLET">Wallet (eSewa, Khalti…)</option>
                      <option value="CARD">Card</option>
                    </select>
                  </label>
                  {paymentMethod !== "CASH" && <input
                    placeholder={paymentMethod === "CHEQUE" ? "Cheque number" : paymentMethod === "BANK" ? "Bank reference" : "Transaction reference"}
                    value={paymentReference}
                    maxLength={100}
                    onChange={(e) => setPaymentReference(e.target.value)}
                    style={{ marginTop: 6 }}
                  />}
                </>
              )}
            </label>
            <label>
              Attach invoice (photo / PDF)
              <input type="file" accept="image/*,application/pdf" onChange={(e) => handleInvoiceFile(e.target.files?.[0])} />
              {invoiceFileName && <span style={{ display: "block", fontSize: 12, marginTop: 4 }}>📎 {invoiceFileName} <button type="button" className="ghost" style={{ padding: "2px 8px", fontSize: 11 }} onClick={() => { setInvoiceFileUrl(""); setInvoiceFileName(""); }}>Remove</button></span>}
              {fileMsg && <span style={{ display: "block", color: "#c0392b", fontSize: 12 }}>{fileMsg}</span>}
            </label>
          </div>
          <div className="formActions" style={{ marginBottom: 10 }}>
            <button type="button" className="ghost" onClick={fillSampleLine}>🎲 Fill Sample Line</button>
          </div>
          <div style={{ overflowX: "auto" }}>
          <table>
            <thead>
              <tr>
                <th>Medicine</th><th>Batch # <span className="muted">(pick to auto-fill)</span></th><th>Qty</th><th>Free</th><th title="Rate for the free units (optional, information only)">CC rate <span className="muted">(free)</span></th><th>Buy rate</th><th>Sell rate</th><th title="Maximum retail price on the pack (optional)">MRP</th>
                <th title="VAT % charged on the line after discounts (leave empty for no VAT)">VAT %</th><th>Expiry</th><th style={{ textAlign: "right" }}>Amount</th>
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td>
                    <select value={l.medicineId} onChange={(e) => chooseMedicine(i, e.target.value)} style={{ minWidth: 190 }}>
                      <option value="">Select…</option>
                      <option value="__new">+ New medicine…</option>
                      {meds.map((m) => (
                        <option key={m.id} value={m.id}>{medLabel(m)}</option>
                      ))}
                    </select>
                    {newMed?.line === i && (
                      <div className="newMedInline">
                        <input autoFocus placeholder="Medicine name *" value={newMed.name} onChange={(e) => setNewMed({ ...newMed, name: e.target.value })} onKeyDown={(e) => e.key === "Enter" && (e.preventDefault(), saveNewMedicine())} />
                        <input placeholder="Generic name" value={newMed.genericName} onChange={(e) => setNewMed({ ...newMed, genericName: e.target.value })} />
                        <input placeholder="Strength" value={newMed.strength} onChange={(e) => setNewMed({ ...newMed, strength: e.target.value })} />
                        <span><button type="button" onClick={saveNewMedicine}>Add</button> <button type="button" className="ghost" onClick={() => setNewMed(null)}>Cancel</button></span>
                      </div>
                    )}
                  </td>
                  <td>
                    <input list={`batches-${i}`} value={l.batchNumber} placeholder="New or existing" onChange={(e) => chooseBatch(i, e.target.value)} />
                    <datalist id={`batches-${i}`}>
                      {(meds.find((m) => String(m.id) === l.medicineId)?.batches ?? []).map((b) => (
                        <option key={b.id} value={b.batchNumber}>{`exp ${b.expiryDate.slice(0, 10)} · stock ${b.quantity}`}</option>
                      ))}
                    </datalist>
                  </td>
                  <td><input className="qty" type="number" value={l.quantity} onChange={(e) => updateLine(i, { quantity: e.target.value })} /></td>
                  <td><input className="qty" type="number" min="0" value={l.freeQuantity} onChange={(e) => updateLine(i, { freeQuantity: e.target.value })} aria-label="Free quantity" /></td>
                  <td><input className="qty" type="number" min="0" step="0.01" placeholder="optional" value={l.ccRate} onChange={(e) => updateLine(i, { ccRate: e.target.value })} aria-label="CC rate for free units" /></td>
                  <td><input className="qty" type="number" value={l.purchaseRate} onChange={(e) => updateLine(i, { purchaseRate: e.target.value })} /></td>
                  <td>
                    <input className="qty" type="number" value={l.sellingRate} onChange={(e) => updateLine(i, { sellingRate: e.target.value })} aria-label="Selling rate" />
                    {l.mrp !== "" && l.sellingRate !== "" && Number(l.sellingRate) > Number(l.mrp) && <small style={{ color: "#b54708", display: "block" }} data-testid={`above-mrp-${i}`}>above MRP</small>}
                    {l.sellingRate !== "" && landed[i] > 0 && (
                      <small className="muted" style={{ display: "block", whiteSpace: "nowrap" }} title={`Landed cost per unit Rs. ${landed[i].toFixed(2)} (after discounts${p2(landedCharges) ? " and extra charges" : ""}, free units included, VAT excluded)`}>
                        cost {landed[i].toFixed(2)} · margin {marginPercent(Number(l.sellingRate), landed[i]) ?? "–"}% · markup {markupPercent(Number(l.sellingRate), landed[i]) ?? "–"}%
                      </small>
                    )}
                  </td>
                  <td><input className="qty" type="number" min="0" step="0.01" placeholder="optional" value={l.mrp} onChange={(e) => updateLine(i, { mrp: e.target.value })} aria-label="MRP" /></td>
                  <td>
                    <input className="qty" type="number" min="0" max="100" step="0.01" placeholder="0" value={l.vatPercent} onChange={(e) => updateLine(i, { vatPercent: e.target.value })} aria-label="VAT percent" data-testid={`vat-pct-${i}`} />
                    {vatPs[i] > 0 && <small className="muted" style={{ display: "block" }}>VAT {(vatPs[i] / 100).toFixed(2)}</small>}
                  </td>
                  <td><input type="date" value={l.expiryDate} onChange={(e) => updateLine(i, { expiryDate: e.target.value })} /></td>
                  <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>{((Number(l.quantity) || 0) * (Number(l.purchaseRate) || 0)).toFixed(2)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          </div>
          <div className="purchaseTotals" data-testid="purchase-totals">
            <h3 style={{ margin: "0 0 8px" }}>Invoice discount <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>(one discount for the whole invoice)</span></h3>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <select value={discountMode} onChange={(e) => { setDiscountMode(e.target.value as "PERCENT" | "AMOUNT"); setDiscountValue(""); }} aria-label="Discount type" data-testid="discount-mode">
                <option value="PERCENT">Discount %</option>
                <option value="AMOUNT">Discount amount (Rs.)</option>
              </select>
              <input type="number" min="0" step="0.01" max={discountMode === "PERCENT" ? 100 : undefined} placeholder={discountMode === "PERCENT" ? "e.g. 2" : "e.g. 443.47"} value={discountValue} onChange={(e) => setDiscountValue(e.target.value)} style={{ width: 140 }} aria-label="Discount value" data-testid="discount-value" />
              <label style={{ display: "inline-flex", gap: 6, alignItems: "center", fontWeight: 400 }} title="Freight, transport or other costs of this purchase that are NOT payable to this vendor. Used only for landed cost / margin, never added to the vendor's bill.">
                Extra charges (landed cost only)
                <input type="number" min="0" step="0.01" placeholder="0" value={landedCharges} onChange={(e) => setLandedCharges(e.target.value)} style={{ width: 110 }} aria-label="Extra charges" data-testid="landed-charges" />
              </label>
              <label style={{ display: "inline-flex", gap: 6, alignItems: "center", fontWeight: 400 }}>
                <input type="checkbox" checked={roundOff} onChange={(e) => setRoundOff(e.target.checked)} style={{ width: "auto" }} data-testid="round-off" /> Round net total to the nearest rupee
              </label>
            </div>
            {discountError && <p className="notice error" style={{ marginTop: 8 }}>{discountError}</p>}
            <table style={{ maxWidth: 420, marginLeft: "auto", marginTop: 8 }}>
              <tbody>
                <tr><td>Total</td><td style={{ textAlign: "right" }} data-testid="t-subtotal">{subtotal.toFixed(2)}</td></tr>
                <tr><td>Less discount{discountTotal > 0 ? ` (${discountPctShown.toFixed(2)}%)` : ""}</td><td style={{ textAlign: "right" }} data-testid="t-discount">{discountTotal ? `-${discountTotal.toFixed(2)}` : "0.00"}</td></tr>
                {vatTotal > 0 && <tr><td>VAT (on value after discount)</td><td style={{ textAlign: "right" }} data-testid="t-vat">{vatTotal.toFixed(2)}</td></tr>}
                {roundOff && <tr><td>Rounding</td><td style={{ textAlign: "right" }} data-testid="t-rounding">{rounding.toFixed(2)}</td></tr>}
                <tr><td><b>Net total</b></td><td style={{ textAlign: "right" }}><b data-testid="t-net">Rs. {total.toFixed(2)}</b></td></tr>
              </tbody>
            </table>
          </div>
          <p>
            Net total: <b>Rs. {total.toFixed(2)}</b> · Paid now: <b>Rs. {effectivePaid.toFixed(2)}</b> ·{" "}
            {advanceToApply > 0 && <span>Supplier advance applied: <b className="money-advance">Rs. {advanceToApply.toFixed(2)}</b> · </span>}
            {supplierId ? <span>Will add to Vendor due: <b>Rs. {due.toFixed(2)}</b></span> : <span>Select a vendor to track due</span>}
          </p>
          <div className="formActions">
            <button type="button" className="ghost" onClick={() => setLines([...lines, emptyLine()])}>+ Add line</button>
            <button type="button" className="ghost" onClick={() => saveDraft(false)} disabled={savingDraft || saving || !hasContent} data-testid="save-draft">{savingDraft ? "Saving draft…" : draftId ? "💾 Save Draft" : "💾 Save as Draft"}</button>
            <button type="button" className="ghost" onClick={showPreview} disabled={saving} data-testid="preview-invoice">👁️ Preview Invoice</button>
            <button type="submit" disabled={saving} data-testid="finalize-purchase">{saving ? "Finalizing…" : "✅ Finalize Purchase"}</button>
          </div>
          {msg && (
            <p className="notice">
              {msg}
              {lastReceipt && <> <Link href={`/suppliers/payments/${lastReceipt.id}`}>🖨️ Print payment receipt {lastReceipt.no}</Link></>}
            </p>
          )}
        </form>
      </div>
      {preview && (
        <div className="modalBackdrop" role="dialog" aria-modal="true" aria-label="Purchase invoice preview" data-testid="preview-modal" onClick={() => setPreview(null)}>
          <div className="modal" style={{ maxWidth: 1000 }} onClick={(e) => e.stopPropagation()}>
            <h2 style={{ marginTop: 0 }}>Preview — not saved yet</h2>
            <p>
              <b>Vendor:</b> {preview.supplier ?? "—"} · <b>Invoice:</b> {preview.invoiceNo ?? "—"} · <b>Payment:</b> {preview.paymentType === "CASH" ? "Cash (paid in full)" : `Credit, paid now Rs. ${preview.paidAmount.toFixed(2)}`}
            </p>
            {preview.warnings.length > 0 && <div className="notice error">{preview.warnings.map((w, i) => <div key={i}>⚠️ {w}</div>)}</div>}
            <div style={{ overflowX: "auto" }}>
              <table>
                <thead><tr><th>Medicine</th><th>Batch</th><th>Qty</th><th>Free</th><th>Rate</th><th>Disc.</th><th>VAT</th><th>Amount</th><th>Sell</th><th>Cost/unit</th><th>Margin</th></tr></thead>
                <tbody>
                  {preview.lines.map((l, i) => (
                    <tr key={i}>
                      <td>{l.medicine}</td><td>{l.batchNumber}</td><td>{l.quantity}</td><td>{l.freeQuantity || ""}</td><td>{l.purchaseRate.toFixed(2)}</td>
                      <td>{l.discount ? l.discount.toFixed(2) : ""}</td><td>{l.vat ? `${l.vat.toFixed(2)}${l.vatRate != null ? ` (${l.vatRate}%)` : ""}` : "—"}</td>
                      <td>{l.amount.toFixed(2)}</td><td>{l.sellingRate.toFixed(2)}{l.mrp != null ? ` / MRP ${l.mrp.toFixed(2)}` : ""}</td><td>{l.landedUnitCost.toFixed(2)}</td><td>{l.margin != null ? `${l.margin}%` : "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <table style={{ maxWidth: 380, marginLeft: "auto" }}>
              <tbody>
                <tr><td>Subtotal</td><td style={{ textAlign: "right" }}>{preview.totals.subtotal.toFixed(2)}</td></tr>
                <tr><td>Discount</td><td style={{ textAlign: "right" }}>{preview.totals.discountAmount ? `-${preview.totals.discountAmount.toFixed(2)}` : "0.00"}</td></tr>
                <tr><td>Taxable value</td><td style={{ textAlign: "right" }}>{preview.totals.taxableAmount.toFixed(2)}</td></tr>
                <tr><td>VAT</td><td style={{ textAlign: "right" }}>{preview.totals.vatAmount.toFixed(2)}</td></tr>
                {preview.totals.roundingAmount !== 0 && <tr><td>Rounding</td><td style={{ textAlign: "right" }}>{preview.totals.roundingAmount.toFixed(2)}</td></tr>}
                <tr><td><b>Net total (payable to vendor)</b></td><td style={{ textAlign: "right" }}><b data-testid="preview-total">Rs. {preview.totals.totalAmount.toFixed(2)}</b></td></tr>
                {preview.totals.landedCharges > 0 && <tr><td className="muted">Extra charges (cost only)</td><td className="muted" style={{ textAlign: "right" }}>{preview.totals.landedCharges.toFixed(2)}</td></tr>}
              </tbody>
            </table>
            <div className="formActions">
              <button type="button" className="ghost" onClick={() => setPreview(null)}>← Back to edit</button>
              <button type="button" className="ghost" onClick={() => window.print()}>🖨️ Print preview</button>
              <button type="button" onClick={() => submit()} disabled={saving} data-testid="preview-finalize">{saving ? "Finalizing…" : "✅ Finalize Purchase"}</button>
            </div>
          </div>
        </div>
      )}
      <div className="panel" data-testid="drafts-panel">
        <h2>Purchase drafts <span className="muted" style={{ fontWeight: 400, fontSize: 13 }}>(saved, not yet finalized — stock and vendor balances not changed)</span></h2>
        {drafts.length === 0 ? (
          <p className="muted">No open drafts.</p>
        ) : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead><tr><th>Draft</th><th>Vendor</th><th>Invoice</th><th>Lines</th><th>Last saved</th><th>By</th><th></th></tr></thead>
              <tbody>
                {drafts.map((d) => (
                  <tr key={d.id} style={d.id === draftId ? { background: "rgba(255, 200, 0, 0.12)" } : undefined}>
                    <td>#{d.id}</td><td>{d.supplierName ?? "—"}</td><td>{d.invoiceNo ?? "—"}</td><td>{d.lines}</td>
                    <td style={{ whiteSpace: "nowrap" }}>{new Date(d.updatedAt).toLocaleString()}</td><td>{d.updatedBy ?? d.createdBy ?? "—"}</td>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <button type="button" className="ghost" onClick={() => resumeDraft(d.id)} data-testid={`resume-draft-${d.id}`}>{d.id === draftId ? "Editing" : "Resume / Edit"}</button>{" "}
                      <button type="button" className="ghost" onClick={() => deleteDraftRow(d.id)} data-testid={`delete-draft-${d.id}`}>Delete</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <div className="panel">
        <h2>Recent purchases</h2>
        <table>
          <thead>
            <tr><th>Date</th><th>Invoice</th><th>Supplier (Party)</th><th>Items</th><th>Total</th><th>Paid</th><th>Returned</th><th>Due</th><th>Status</th><th></th></tr>
          </thead>
          <tbody>
            {purchases.map((p) => (
              <tr key={p.id}>
                <td style={{ whiteSpace: "nowrap" }}>{formatDual(p.purchaseDate)}</td>
                <td>{p.invoiceNo ?? `#${p.id}`}</td>
                <td>{p.supplier ? <Link href={`/suppliers/${p.supplier.id}`}>{p.supplier.name}</Link> : "—"}</td>
                <td>{p.items.map((it) => `${it.medicine.name} (${it.batch.batchNumber}) ×${it.quantity}${it.freeQuantity ? `+${it.freeQuantity} free` : ""}`).join(", ")}</td>
                <td>Rs. {p.totalAmount.toFixed(2)}</td>
                <td>Rs. {p.paidAmount.toFixed(2)}</td>
                <td>{p.returnedAmount ? `Rs. ${p.returnedAmount.toFixed(2)}` : "—"}</td>
                <td>{p.status !== "CANCELLED" && p.dueAmount > 0 ? <b style={{ color: "#c0392b" }}>Rs. {p.dueAmount.toFixed(2)}</b> : "—"}</td>
                <td>{p.status === "CANCELLED" ? <span className="badge void">Voided</span> : p.dueAmount > 0 ? <span className="badge warn">Due</span> : <span className="badge ok">Paid</span>}</td>
                <td><Link href={`/purchases/${p.id}`}>View / Print</Link></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function PurchasesPage() {
  return (
    <Suspense fallback={<section><p>Loading…</p></section>}>
      <PurchasesPageInner />
    </Suspense>
  );
}
