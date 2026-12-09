import { NextResponse } from "next/server";
import { z } from "zod";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { audit } from "@/lib/audit";
import { getVatLock, isDateString, nepalToday } from "@/lib/period-lock";
import { requireReauth } from "@/lib/reauth";

// VAT period lock settings — a dedicated route on purpose: the field is NOT part of the
// full-profile PUT (/api/settings), so editing the pharmacy profile can never move the lock.
//
//   GET  any signed-in user of the pharmacy -> { vatLockedThrough, today }   (Nepal dates)
//   PUT  Pharmacy Admin only
//          lock forward / set first time : { vatLockedThrough: "YYYY-MM-DD", reason? }
//          reopen (earlier date) or clear: { vatLockedThrough: <earlier>|null, reason, password }
//        Reopening or clearing needs the admin's password (re-authentication) and a reason
//        of at least 5 characters. Every change is audited with the before / after dates.
//        The password is verified and discarded — never stored, logged or audited.

export async function GET() {
  try {
    const { db, pharmacyId } = await requireTenant({ access: "read" });
    return NextResponse.json({ vatLockedThrough: await getVatLock(db, pharmacyId), today: nepalToday() }, { headers: { "Cache-Control": "no-store" } });
  } catch (e) {
    return apiError(e);
  }
}

const putInput = z
  .object({
    vatLockedThrough: z.union([z.string(), z.null()], { required_error: "vatLockedThrough is required (a date, or null to clear the lock)" }),
    reason: z.union([z.string(), z.null()]).optional(),
    password: z.string().max(200).optional(),
    /** Optional optimistic check: the lock date the screen was showing. */
    expectedCurrent: z.union([z.string(), z.null()]).optional(),
  })
  .strict();

export async function PUT(req: Request) {
  try {
    const session = await requireTenant({ admin: true });
    const { db, pharmacyId } = session;
    requireJson(req);
    const b = parseOrThrow(putInput, await readJson(req));

    const next = b.vatLockedThrough;
    if (next !== null && !isDateString(next)) throw httpError(400, "vatLockedThrough must be a real date (YYYY-MM-DD) or null");
    if (next !== null && next > nepalToday()) throw httpError(400, "The VAT lock date cannot be in the future");
    const reason = typeof b.reason === "string" ? b.reason.trim() : "";
    if (reason.length > 500) throw httpError(400, "reason must be at most 500 characters");

    // Peek (no lock) to decide whether this is a reopen that needs re-authentication.
    const peek = await getVatLock(db, pharmacyId);
    const reopening = peek !== null && (next === null || next < peek);
    if (reopening) {
      if (reason.length < 5) throw httpError(400, "Enter the reason for reopening the VAT period (at least 5 characters)", { code: "REASON_REQUIRED" });
      await requireReauth(db, session, b.password, req, "VAT lock reopen");
    }

    const result = await db.$transaction(
      async (tx) => {
        // Serialise with purchase writes (they take FOR SHARE on this row) and other lock changes.
        await tx.$queryRaw`SELECT "id" FROM "Pharmacy" WHERE "id" = ${pharmacyId} FOR UPDATE`;
        const before = await getVatLock(tx, pharmacyId);
        if (b.expectedCurrent !== undefined && b.expectedCurrent !== before) {
          throw httpError(409, "The VAT lock was changed by someone else. Reload and try again.", { code: "VAT_LOCK_CHANGED", vatLockedThrough: before });
        }
        if (before === next) return { changed: false, before, after: before };
        // The decision may have changed between the peek and the lock: re-check.
        const reopeningNow = before !== null && (next === null || next < before);
        if (reopeningNow && !reopening) throw httpError(409, "The VAT lock changed while you were working. Reload and try again.", { code: "VAT_LOCK_CHANGED", vatLockedThrough: before });
        await tx.pharmacy.update({ where: { id: pharmacyId }, data: { vatLockedThrough: next === null ? null : new Date(`${next}T00:00:00.000Z`) } });
        await audit(tx, {
          pharmacyId,
          actor: { id: session.id, username: session.username, role: session.role },
          category: "BUSINESS",
          action: next === null ? "VAT_LOCK_CLEARED" : reopeningNow ? "VAT_LOCK_REOPENED" : "VAT_LOCK_SET",
          entity: "Pharmacy",
          entityId: pharmacyId,
          reason: reason || null,
          metadata: { before: { vatLockedThrough: before }, after: { vatLockedThrough: next }, reauthenticated: reopeningNow },
          request: req,
        });
        return { changed: true, before, after: next };
      },
      { timeout: 30_000 }
    );
    return NextResponse.json({ vatLockedThrough: result.after, previous: result.before, changed: result.changed });
  } catch (e) {
    return apiError(e);
  }
}
