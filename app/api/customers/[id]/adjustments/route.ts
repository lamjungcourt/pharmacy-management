import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { amount, idempotencyKey, parseOrThrow } from "@/lib/validation/common";
import { audit } from "@/lib/audit";
import { fromPaisa, toPaisa } from "@/lib/money";
import { getCustomerLedger, nepalDayStart, nepalToday } from "@/lib/customer-ledger";
import { latestEventAt } from "@/lib/sales-money";

const input = z.object({
  type: z.enum(["DEBIT", "CREDIT"], { errorMap: () => ({ message: "type must be DEBIT or CREDIT" }) }),
  amount: amount("amount"),
  reason: z
    .string({ required_error: "reason is required" })
    .trim()
    .min(3, "reason must be at least 3 characters")
    .max(300, "reason must be at most 300 characters"),
  adjustmentDate: z.union([z.string(), z.null(), z.undefined()]),
  idempotencyKey,
});

// Authorised balance adjustment for a customer (Pharmacy Admin only). Append-only: a
// mistake is corrected with an opposite adjustment, never by editing history.
//   DEBIT  increases what the customer owes; CREDIT reduces it (never below zero).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await requireTenant({ admin: true, perm: ["customers", "edit"] });
    const { db, pharmacyId } = session;
    requireJson(req);
    const customerId = Number((await params).id);
    if (!Number.isInteger(customerId) || customerId <= 0) throw httpError(400, "Invalid customer");
    const b = parseOrThrow(input, await readJson(req));

    const today = nepalToday();
    const ds = b.adjustmentDate ? String(b.adjustmentDate) : today;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(ds) || Number.isNaN(Date.parse(ds + "T00:00:00Z"))) throw httpError(400, "adjustmentDate must be a date (YYYY-MM-DD)");
    if (ds > today) throw httpError(400, "adjustmentDate cannot be in the future");
    // Today keeps the real time (true order of today's entries); a past day is noon Nepal time.
    const adjustmentDate = ds === today ? new Date() : new Date(nepalDayStart(ds).getTime() + 12 * 3_600_000);

    const result = await db.$transaction(async (tx) => {
      // Serialise all balance changes for this customer (and same-key retries).
      const locked = await tx.$queryRaw<{ id: number }[]>`SELECT "id" FROM "Customer" WHERE "id" = ${customerId} AND "pharmacyId" = ${pharmacyId} FOR UPDATE`;
      if (locked.length === 0) throw httpError(404, "Customer not found");

      const existing = await tx.customerAdjustment.findFirst({ where: { idempotencyKey: b.idempotencyKey } });
      if (existing) {
        if (existing.customerId !== customerId || existing.type !== b.type || toPaisa(existing.amount) !== toPaisa(b.amount)) {
          throw httpError(409, "This adjustment key was already used for a different adjustment");
        }
        return { adjustment: existing, replayed: true };
      }
      const ledgerNow = await getCustomerLedger(tx, customerId);
      const latest = latestEventAt(ledgerNow);
      if (latest && adjustmentDate < latest && ds !== today) {
        throw httpError(409, `The adjustment date cannot be earlier than the customer's last transaction (${latest.toISOString().slice(0, 10)})`);
      }
      if (b.type === "CREDIT") {
        const ledger = ledgerNow;
        if (toPaisa(b.amount) > toPaisa(Math.max(0, ledger.currentBalance))) {
          throw httpError(400, `A credit adjustment cannot exceed what the customer owes (Rs. ${Math.max(0, ledger.currentBalance).toFixed(2)})`);
        }
      }
      const adjustment = await tx.customerAdjustment.create({
        data: {
          pharmacyId, customerId, type: b.type, amount: b.amount, reason: b.reason, adjustmentDate,
          createdById: session.id, createdByUsername: session.username, idempotencyKey: b.idempotencyKey,
        },
      });
      // Keep the app's existing stored balance in step with the records (same transaction).
      const delta = b.type === "DEBIT" ? b.amount : -b.amount;
      const updated = await tx.customer.update({ where: { id: customerId }, data: { dueAmount: { increment: delta } } });
      const tidy = fromPaisa(toPaisa(updated.dueAmount));
      if (tidy !== updated.dueAmount) await tx.customer.update({ where: { id: customerId }, data: { dueAmount: tidy } });
      await audit(tx, {
        pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS",
        action: "CUSTOMER_ADJUSTMENT", entity: "Customer", entityId: customerId, reason: b.reason,
        metadata: { adjustmentId: adjustment.id, type: b.type, amount: b.amount, adjustmentDate: adjustmentDate.toISOString() }, request: req,
      });
      return { adjustment, replayed: false };
    });
    return NextResponse.json(result, { status: result.replayed ? 200 : 201 });
  } catch (e) {
    return apiError(e);
  }
}
