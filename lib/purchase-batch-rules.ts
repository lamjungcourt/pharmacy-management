// Batch decision rules for purchase amendments (RC3.2). Pure functions — no database access.
//
// A MedicineBatch (medicine + batch number) is SHARED: other purchases, sales, returns and manual
// price changes all touch it. So an amendment never copies a line's values onto a batch blindly.
//
//   New line into a batch that does not exist ........ CREATE the batch with the line's values.
//   New line into an existing batch .................. MERGE: only the quantity is added.
//        * expiry dates must be the same calendar day, otherwise the amendment is rejected;
//        * purchase rate / selling rate / MRP / landed cost of the batch are KEPT (a difference is
//          reported, never applied). The one exception is an MRP that was never recorded (null):
//          it is filled from the line, as every purchase has always done.
//   Existing line whose values change ................ UPDATE the batch value ONLY when
//        * this line is the SOLE live purchase line of that batch (no other non-voided purchase line
//          and no other line of this request uses it), AND
//        * the batch still holds exactly the value this line recorded (compare-and-swap: a later
//          manual price change or other movement is never overwritten).
//        Otherwise the batch keeps its value and the decision is reported as KEPT_EXISTING.
//   Expiry of an existing line ....................... changed only on a sole-owner batch, else rejected.
//
// No weighted-average costing: a batch value is either replaced by the new line's own value
// (sole owner + compare-and-swap) or left alone.

export type SharedField = "purchaseRate" | "sellingRate" | "mrp" | "landedCost";
export const SHARED_FIELDS: SharedField[] = ["purchaseRate", "sellingRate", "mrp", "landedCost"];

export type SharedValues = {
  purchaseRate: number;
  sellingRate: number;
  mrp: number | null;
  landedCost: number | null;
};

export type BatchValues = SharedValues & { expiryDate: Date | string };

export type Decision = {
  field: SharedField | "expiryDate";
  action: "MATCH" | "UPDATED" | "KEPT_EXISTING" | "SET_NEW";
  batchValue: number | string | null;
  lineValue: number | string | null;
  reason?: string;
};

export type Reject = { code: "BATCH_EXPIRY_MISMATCH" | "BATCH_SHARED_EXPIRY"; message: string };

/** Float comparison tolerant of representation noise (money has 2 decimals, unit costs a few more). */
export function sameNumber(a: number | null | undefined, b: number | null | undefined): boolean {
  if (a == null || b == null) return a == null && b == null;
  return Math.abs(a - b) < 1e-6;
}

/** Calendar day (YYYY-MM-DD, as the app stores expiry dates) of a Date or date string. */
export function dayKey(d: Date | string): string {
  return new Date(d).toISOString().slice(0, 10);
}

export type NewLineBatchDecision =
  | { action: "CREATE"; decisions: Decision[]; reject?: undefined }
  | { action: "MERGE"; decisions: Decision[]; fillMrp: boolean; reject?: undefined }
  | { action: "REJECT"; decisions: Decision[]; reject: Reject };

/** A new line (or a line moved to another batch) targets (medicine, batch number). */
export function decideNewLineBatch(
  existing: BatchValues | null,
  line: SharedValues & { expiryDate: string },
  label: string
): NewLineBatchDecision {
  if (!existing) return { action: "CREATE", decisions: [] };
  if (dayKey(existing.expiryDate) !== dayKey(line.expiryDate)) {
    return {
      action: "REJECT",
      decisions: [],
      reject: {
        code: "BATCH_EXPIRY_MISMATCH",
        message: `${label}: batch already exists with expiry ${dayKey(existing.expiryDate)}, but this line says ${dayKey(line.expiryDate)}. Use the same expiry, or a different batch number.`,
      },
    };
  }
  const decisions: Decision[] = [];
  let fillMrp = false;
  for (const f of SHARED_FIELDS) {
    const b = existing[f];
    const l = line[f];
    if (f === "mrp" && b == null && l != null) {
      decisions.push({ field: f, action: "SET_NEW", batchValue: null, lineValue: l, reason: "MRP was not recorded on the batch" });
      fillMrp = true;
    } else if (sameNumber(b, l)) {
      decisions.push({ field: f, action: "MATCH", batchValue: b, lineValue: l });
    } else {
      // landed cost of a merged line is informational: the batch keeps its own.
      decisions.push({ field: f, action: "KEPT_EXISTING", batchValue: b, lineValue: l, reason: "Batch is shared with earlier stock — its value is not overwritten" });
    }
  }
  return { action: "MERGE", decisions, fillMrp };
}

export type ExistingLineBatchDecision = {
  updates: Partial<Record<SharedField, number | null>>;
  expiryUpdate: string | null;
  decisions: Decision[];
  reject?: Reject;
};

/**
 * An EXISTING purchase line keeps its batch; its recorded values change (edit, or recalculation after
 * the invoice changed). Decide, per shared field that changed, whether the batch may follow.
 *  - `old`: what this line recorded before; `next`: what it records now.
 *  - `soleOwner`: no other live purchase line / request line uses this batch.
 */
export function decideExistingLineBatchUpdate(
  batch: BatchValues,
  soleOwner: boolean,
  old: SharedValues,
  next: SharedValues,
  expiryTo: string | null,
  label: string
): ExistingLineBatchDecision {
  const updates: ExistingLineBatchDecision["updates"] = {};
  const decisions: Decision[] = [];
  for (const f of SHARED_FIELDS) {
    if (sameNumber(old[f], next[f])) continue;
    if (soleOwner && sameNumber(batch[f], old[f])) {
      updates[f] = next[f];
      decisions.push({ field: f, action: "UPDATED", batchValue: batch[f], lineValue: next[f], reason: "Sole purchase of this batch and the batch still holds this line's recorded value" });
    } else {
      decisions.push({
        field: f,
        action: "KEPT_EXISTING",
        batchValue: batch[f],
        lineValue: next[f],
        reason: soleOwner ? "The batch value was changed after this purchase (compare-and-swap would not match)" : "The batch is shared with other purchases",
      });
    }
  }
  let expiryUpdate: string | null = null;
  if (expiryTo != null && dayKey(expiryTo) !== dayKey(batch.expiryDate)) {
    if (!soleOwner) {
      return {
        updates,
        expiryUpdate,
        decisions,
        reject: { code: "BATCH_SHARED_EXPIRY", message: `${label}: the batch is shared with other purchases, so its expiry (${dayKey(batch.expiryDate)}) cannot be changed here.` },
      };
    }
    expiryUpdate = dayKey(expiryTo);
    decisions.push({ field: "expiryDate", action: "UPDATED", batchValue: dayKey(batch.expiryDate), lineValue: expiryUpdate, reason: "Sole purchase of this batch" });
  }
  return { updates, expiryUpdate, decisions };
}
