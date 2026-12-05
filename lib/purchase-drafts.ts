// Purchase drafts (RC3): Save Draft → Edit / Resume → Preview → Finalize.
//
//  * A draft is the purchase form exactly as typed (it may be incomplete). It lives in the
//    database, so it survives closing the browser, a power cut or an app restart.
//  * A draft NEVER changes stock, batches or supplier balances.
//  * Saving uses a version number: if the same draft was saved elsewhere in the meantime,
//    the older copy is refused (409) instead of silently overwriting the newer one.
//  * Finalizing locks the draft row, validates it with the SAME rules as "Save Purchase",
//    records the purchase in the same transaction and marks the draft FINALIZED. A second
//    finalize (double click, retry, two counters) returns the purchase already recorded —
//    never a second one (row lock + unique Draft.purchaseId + purchase idempotency key).
//  * Deleting is a soft delete (kept for the audit trail), by the person who created the
//    draft or a Pharmacy Admin, with an optional reason.
import type { Prisma } from "@prisma/client";
import { httpError } from "./api-error";
import { audit } from "./audit";
import { parseOrThrow } from "./validation/common";
import { purchaseCreateInput } from "./validation/purchase";
import { checkPurchaseInput, createPurchaseInTx, termsOf } from "./purchase-create";
import { computePurchaseTotals } from "./purchase-service";

type Tx = Prisma.TransactionClient;
export type DraftActor = { id: number; username: string; role: "PHARMACY_ADMIN" | "CASHIER" | "SUPER_ADMIN"; pharmacyId: number };

export const MAX_DRAFT_BYTES = 6 * 1024 * 1024; // room for an attached invoice photo (4 MB file → ~5.4 MB as text)

/** Accept any form state, but only a plain object of a sane size and shape. */
export function cleanDraftData(data: unknown): Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw httpError(400, "Draft data must be an object");
  const json = JSON.stringify(data);
  if (json.length > MAX_DRAFT_BYTES) throw httpError(413, "This draft is too large to save (is the attached file bigger than 4 MB?)");
  const d = data as Record<string, unknown>;
  if (d.items !== undefined && (!Array.isArray(d.items) || d.items.length > 500)) throw httpError(400, "Draft items must be a list of at most 500 lines");
  return JSON.parse(json);
}

const text = (v: unknown, max: number) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const supplierOf = (d: Record<string, unknown>) => {
  const n = Number(d.supplierId);
  return Number.isInteger(n) && n > 0 ? n : null;
};

async function lockDraft(tx: Tx, id: number, pharmacyId: number) {
  const rows = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "PurchaseDraft" WHERE "id" = ${id} AND "pharmacyId" = ${pharmacyId} FOR UPDATE`;
  if (rows.length === 0) throw httpError(404, "Draft not found");
  return tx.purchaseDraft.findUniqueOrThrow({ where: { id } });
}

export async function createDraft(tx: Tx, actor: DraftActor, data: unknown, request?: Request | null) {
  const d = cleanDraftData(data);
  const draft = await tx.purchaseDraft.create({
    data: { pharmacyId: actor.pharmacyId, data: d as Prisma.InputJsonValue, supplierId: supplierOf(d), invoiceNo: text(d.invoiceNo, 100), createdById: actor.id, updatedById: actor.id },
  });
  await audit(tx, { pharmacyId: actor.pharmacyId, actor, category: "BUSINESS", action: "PURCHASE_DRAFT_CREATED", entity: "PurchaseDraft", entityId: draft.id, request: request ?? null });
  return draft;
}

export async function saveDraft(tx: Tx, actor: DraftActor, id: number, data: unknown, version: number) {
  const draft = await lockDraft(tx, id, actor.pharmacyId);
  if (draft.status === "FINALIZED") throw httpError(409, "This draft was already finalized — open the purchase to edit it");
  if (draft.status === "DELETED") throw httpError(409, "This draft was deleted");
  if (!Number.isInteger(version) || version !== draft.version) {
    throw httpError(409, "This draft was changed elsewhere since you opened it — reload it before saving", { currentVersion: draft.version, updatedAt: draft.updatedAt });
  }
  const d = cleanDraftData(data);
  return tx.purchaseDraft.update({
    where: { id },
    data: { data: d as Prisma.InputJsonValue, supplierId: supplierOf(d), invoiceNo: text(d.invoiceNo, 100), version: draft.version + 1, updatedById: actor.id },
  });
}

export async function deleteDraft(tx: Tx, actor: DraftActor, id: number, reason: string | null, request?: Request | null) {
  const draft = await lockDraft(tx, id, actor.pharmacyId);
  if (draft.status === "FINALIZED") throw httpError(409, "A finalized draft cannot be deleted — void the purchase instead");
  if (draft.status === "DELETED") return draft;
  if (actor.role !== "PHARMACY_ADMIN" && draft.createdById !== actor.id) throw httpError(403, "Only the person who started this draft or a Pharmacy Admin can delete it");
  const updated = await tx.purchaseDraft.update({ where: { id }, data: { status: "DELETED", deletedAt: new Date(), deletedById: actor.id, deleteReason: reason } });
  await audit(tx, {
    pharmacyId: actor.pharmacyId, actor, category: "BUSINESS", action: "PURCHASE_DRAFT_DELETED", entity: "PurchaseDraft", entityId: id, reason,
    metadata: { invoiceNo: draft.invoiceNo, supplierId: draft.supplierId, lines: Array.isArray((draft.data as { items?: unknown[] })?.items) ? (draft.data as { items: unknown[] }).items.length : 0 },
    request: request ?? null,
  });
  return updated;
}

/** Parse a draft (or any form state) with the real purchase rules. Throws a 400 naming what is missing. */
export function parseForFinalize(data: Record<string, unknown>, idempotencyKey: string) {
  const items = Array.isArray(data.items)
    ? (data.items as Record<string, unknown>[]).filter((l) => l && (l.medicineId || l.batchNumber || l.quantity))
    : [];
  const b = parseOrThrow(purchaseCreateInput, { ...data, items, idempotencyKey });
  // A cash purchase is paid in full by definition: use the server's own total.
  if (b.paymentType === "CASH") b.paidAmount = computePurchaseTotals(b.items, termsOf(b)).totalAmount;
  const checked = checkPurchaseInput(b);
  return { b, checked };
}

export async function finalizeDraft(tx: Tx, actor: DraftActor, id: number, expectedVersion: number | null, request?: Request | null) {
  const draft = await lockDraft(tx, id, actor.pharmacyId);
  if (draft.status === "FINALIZED" && draft.purchaseId != null) return { purchaseId: draft.purchaseId, replayed: true, draft };
  if (draft.status === "DELETED") throw httpError(409, "This draft was deleted and cannot be finalized");
  if (expectedVersion != null && expectedVersion !== draft.version) {
    throw httpError(409, "This draft was changed elsewhere since you opened it — reload it and check before finalizing", { currentVersion: draft.version });
  }
  const { b, checked } = parseForFinalize(draft.data as Record<string, unknown>, `draft-${draft.id}-${draft.createdAt.getTime()}`);
  const { purchaseId, replayed } = await createPurchaseInTx(tx, actor.id, actor.pharmacyId, b, checked);
  const done = await tx.purchaseDraft.update({ where: { id }, data: { status: "FINALIZED", purchaseId, finalizedAt: new Date(), finalizedById: actor.id } });
  await audit(tx, {
    pharmacyId: actor.pharmacyId, actor, category: "BUSINESS", action: "PURCHASE_DRAFT_FINALIZED", entity: "Purchase", entityId: purchaseId,
    metadata: { draftId: id, invoiceNo: b.invoiceNo, supplierId: b.supplierId, total: checked.totals.totalAmount, vat: checked.totals.vatAmount, lines: b.items.length },
    request: request ?? null,
  });
  return { purchaseId, replayed, draft: done };
}
