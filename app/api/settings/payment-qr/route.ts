import { NextResponse } from "next/server";
import { createHash } from "node:crypto";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { QR_MAX_BYTES, validateQrImage } from "@/lib/payment-qr";

// The pharmacy's payment QR code (printed on every bill).
//   GET     any signed-in user of the pharmacy (cashiers print bills) -> { qr, updatedAt }
//   POST    Pharmacy Admin: upload or replace (multipart form, field "file")
//   DELETE  Pharmacy Admin: remove
// Stored on the pharmacy record (permanent, survives restarts); audited.

export async function GET() {
  try {
    const { db, pharmacyId } = await requireTenant({ access: "read" });
    const p = await db.pharmacy.findUnique({ where: { id: pharmacyId }, select: { paymentQr: true, paymentQrUpdatedAt: true } });
    return NextResponse.json(
      { qr: p?.paymentQr ?? null, updatedAt: p?.paymentQrUpdatedAt?.toISOString() ?? null },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req: Request) {
  try {
    const session = await requireTenant({ admin: true });
    const { db, pharmacyId } = session;
    const declared = Number(req.headers.get("content-length") ?? 0);
    if (declared > QR_MAX_BYTES + 64 * 1024) throw httpError(413, "The QR image is too large (maximum 2 MB)");
    if (!(req.headers.get("content-type") ?? "").toLowerCase().startsWith("multipart/form-data")) {
      throw httpError(415, "Upload the QR image as a file");
    }
    let form: FormData;
    try {
      form = await req.formData();
    } catch {
      throw httpError(400, "Could not read the upload");
    }
    const file = form.get("file");
    if (!file || typeof file === "string") throw httpError(400, "Choose a QR image to upload");
    if (file.size > QR_MAX_BYTES) throw httpError(400, "The QR image is too large (maximum 2 MB)");
    const img = validateQrImage(Buffer.from(await file.arrayBuffer()));
    const sha256 = createHash("sha256").update(img.dataUrl).digest("hex");

    const result = await db.$transaction(async (tx) => {
      const before = await tx.pharmacy.findUnique({ where: { id: pharmacyId }, select: { paymentQr: true } });
      const replaced = !!before?.paymentQr;
      const updated = await tx.pharmacy.update({
        where: { id: pharmacyId },
        data: { paymentQr: img.dataUrl, paymentQrUpdatedAt: new Date() },
        select: { paymentQr: true, paymentQrUpdatedAt: true },
      });
      await audit(tx, {
        pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS",
        action: replaced ? "PAYMENT_QR_REPLACED" : "PAYMENT_QR_UPLOADED", entity: "Pharmacy", entityId: pharmacyId,
        metadata: { type: img.mime, bytes: img.bytes, width: img.width, height: img.height, sha256, fileName: String(file.name ?? "").slice(0, 120) },
        request: req,
      });
      return { replaced, updated };
    });
    return NextResponse.json(
      { qr: result.updated.paymentQr, updatedAt: result.updated.paymentQrUpdatedAt?.toISOString() ?? null, replaced: result.replaced },
      { status: result.replaced ? 200 : 201 }
    );
  } catch (e) {
    return apiError(e);
  }
}

export async function DELETE(req: Request) {
  try {
    const session = await requireTenant({ admin: true });
    const { db, pharmacyId } = session;
    await db.$transaction(async (tx) => {
      const before = await tx.pharmacy.findUnique({ where: { id: pharmacyId }, select: { paymentQr: true } });
      if (!before?.paymentQr) return;
      await tx.pharmacy.update({ where: { id: pharmacyId }, data: { paymentQr: null, paymentQrUpdatedAt: new Date() } });
      await audit(tx, {
        pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS",
        action: "PAYMENT_QR_REMOVED", entity: "Pharmacy", entityId: pharmacyId, request: req,
      });
    });
    return NextResponse.json({ qr: null });
  } catch (e) {
    return apiError(e);
  }
}
