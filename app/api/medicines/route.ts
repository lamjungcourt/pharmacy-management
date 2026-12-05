import { audit } from "@/lib/audit";
import { NextResponse } from "next/server";
import type { Prisma } from "@prisma/client";
import { requireTenant } from "@/lib/tenant";
import { formatSku, nextDocNumber } from "@/lib/doc-sequence";
import { apiError, httpError, readJson, requireJson } from "@/lib/api-error";
import { parseOrThrow } from "@/lib/validation/common";
import { medicineMasterInput } from "@/lib/validation/medicine";
import { purchaseCreateInput, purchaseLineInput, type PurchaseLineInput } from "@/lib/validation/purchase";
import { computePurchaseTotals } from "@/lib/purchase-service";
import { checkPurchaseInput, createPurchaseInTx, purchaseResult, type PurchaseCreateInput } from "@/lib/purchase-create";
import { canSeeCost, redactMedicineForRole } from "@/lib/authz";

export async function GET(req: Request) {
  try {
  const session = await requireTenant({ perm: ["medicines", "view"] });
  const db = session.db;
  const admin = canSeeCost(session);
  const { searchParams } = new URL(req.url);
  const q = searchParams.get("q") ?? "";
  const includeInactive = searchParams.get("includeInactive") === "1";
  // RC3.1: ?vat=unclassified | applicable | exempt
  const vat = searchParams.get("vat");
  const vatFilter = vat === "unclassified" ? { vatExempt: null } : vat === "applicable" ? { vatExempt: false } : vat === "exempt" ? { vatExempt: true } : {};
  const medicines = await db.medicine.findMany({
    where: {
      AND: [
        includeInactive ? {} : { isActive: true },
        vatFilter,
        {
          OR: [
            { name: { contains: q, mode: "insensitive" } },
            { genericName: { contains: q, mode: "insensitive" } },
            { sku: { contains: q, mode: "insensitive" } },
            { barcode: { contains: q, mode: "insensitive" } },
            { batches: { some: { batchNumber: { contains: q, mode: "insensitive" } } } },
          ],
        },
      ],
    },
    include: { batches: { include: { supplier: true }, orderBy: { expiryDate: "asc" } } },
    orderBy: { name: "asc" },
  });
  // Medicine is the central master record referenced everywhere (Stock, Purchases,
  // Sales, Reports, Dashboard...). Whatever reaches a Cashier through this endpoint
  // must never carry batch.purchaseRate (that's the cost basis profit is computed from).
  const safe = medicines.map((m) => redactMedicineForRole(m, admin));
  return NextResponse.json(safe);
  } catch (e) {
    return apiError(e);
  }
}

// Add a medicine. With stock, the stock-in is recorded as a real Purchase through the
// same path as the Purchases page (vendor, invoice, payment, FIFO, supplier ledger),
// in the same transaction as the medicine — so nothing has to be entered twice.
// entryType "OPENING" is for stock already in the shop before using this app: it adds
// the batch and a stock transaction but no purchase and no amount owed to a vendor.
export async function POST(req: Request) {
  try {
    const session = await requireTenant({ perm: ["medicines", "add"] });
    const db = session.db;
    const pharmacyId = session.pharmacyId;
    requireJson(req);
    const b = (await readJson(req)) as Record<string, any>;
    const master = parseOrThrow(medicineMasterInput, b);
    const hasStock = !!(String(b.batchNumber ?? "").trim() || Number(b.quantity) > 0);
    // Stock carries cost (purchase rate), so only an Admin can add it.
    const admin = hasStock ? await requireTenant({ perm: ["purchases", "add"] }) : session;
    const entryType = b.entryType === "OPENING" ? "OPENING" : "PURCHASE";

    let purchaseInput: PurchaseCreateInput | null = null;
    let checked: ReturnType<typeof checkPurchaseInput> | null = null;
    let openingLine: PurchaseLineInput | null = null;
    if (hasStock) {
      const line = {
        medicineId: 1, // placeholder for validation; replaced by the new medicine's id
        batchNumber: b.batchNumber,
        quantity: b.quantity,
        freeQuantity: b.freeQuantity ?? 0,
        purchaseRate: b.purchaseRate ?? 0,
        sellingRate: b.sellingRate === "" || b.sellingRate == null ? undefined : b.sellingRate,
        mrp: b.mrp === "" || b.mrp == null ? undefined : b.mrp,
        discount: b.discount ?? 0,
        vat: b.vat ?? 0,
        expiryDate: b.expiryDate,
      };
      if (entryType === "OPENING") {
        openingLine = parseOrThrow(purchaseLineInput, line);
      } else {
        const paymentType = b.paymentType === "CREDIT" ? "CREDIT" : "CASH";
        const draft = parseOrThrow(purchaseCreateInput, {
          supplierId: b.supplierId,
          invoiceNo: b.invoiceNo,
          purchaseDate: b.purchaseDate || undefined,
          paymentType,
          paidAmount: 0,
          items: [line],
          idempotencyKey: b.idempotencyKey,
        });
        const total = computePurchaseTotals(draft.items).totalAmount;
        const paid = paymentType === "CASH" ? total : b.paidAmount === "" || b.paidAmount == null ? 0 : b.paidAmount;
        purchaseInput = parseOrThrow(purchaseCreateInput, {
          ...draft,
          paidAmount: paid,
          paymentMethod: Number(paid) > 0 && draft.supplierId != null ? b.paymentMethod || "CASH" : null,
          paymentReference: b.paymentReference,
          paidDate: b.purchaseDate || undefined,
          creditDueDate: b.creditDueDate,
        });
        checked = checkPurchaseInput(purchaseInput);
      }
    }

    const result = await db.$transaction(
      async (tx: Prisma.TransactionClient) => {
        // A retried / double-clicked save returns what was already recorded.
        if (purchaseInput) {
          const replay = await tx.purchase.findFirst({ where: { pharmacyId, idempotencyKey: purchaseInput.idempotencyKey }, include: { items: true } });
          if (replay) return { medicineId: replay.items[0]?.medicineId, purchaseId: replay.id, replayed: true };
        }
        const same = await tx.medicine.findFirst({
          where: {
            isActive: true,
            name: { equals: master.name, mode: "insensitive" },
            strength: master.strength ? { equals: master.strength, mode: "insensitive" } : null,
            manufacturer: master.manufacturer ? { equals: master.manufacturer, mode: "insensitive" } : null,
          },
        });
        if (same) {
          throw httpError(409, `"${same.name}" (${same.sku}) already exists — add its new stock from Purchases instead of creating it again`);
        }
        const med = await tx.medicine.create({
          data: { ...master, pharmacyId, sku: master.sku ?? (await nextSku(tx, pharmacyId)) },
        });
        // RC3.1: a VAT classification chosen at registration is recorded like any later change.
        if (master.vatExempt != null) {
          await audit(tx, {
            pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS",
            action: "MEDICINE_VAT_STATUS_CHANGED", entity: "Medicine", entityId: med.id,
            metadata: { medicine: med.name, vatExempt: { before: null, after: master.vatExempt }, at: "registration" }, request: req,
          });
        }

        if (purchaseInput && checked) {
          purchaseInput.items[0].medicineId = med.id;
          const r = await createPurchaseInTx(tx, admin.id, pharmacyId, purchaseInput, checked);
          return { medicineId: med.id, purchaseId: r.purchaseId, replayed: false };
        }
        if (openingLine) {
          const sellingRate = openingLine.sellingRate === undefined || openingLine.sellingRate === "" ? openingLine.purchaseRate : Number(openingLine.sellingRate);
          const supplierId = b.supplierId ? Number(b.supplierId) : null;
          const qty = openingLine.quantity + openingLine.freeQuantity;
          const batch = await tx.medicineBatch.create({
            data: {
              pharmacyId,
              medicineId: med.id,
              batchNumber: openingLine.batchNumber,
              purchaseRate: openingLine.purchaseRate,
              sellingRate,
              mrp: openingLine.mrp ?? null,
              quantity: qty,
              expiryDate: new Date(openingLine.expiryDate),
              supplierId,
            },
          });
          await tx.stockTransaction.create({
            data: {
              pharmacyId,
              medicineId: med.id,
              batchId: batch.id,
              type: "PURCHASE",
              quantity: qty,
              quantityIn: qty,
              balanceAfter: batch.quantity,
              reference: "Opening stock (already in shop, no purchase / no amount owed)",
              supplierId: supplierId ?? undefined,
              userId: admin.id,
            },
          });
        }
        return { medicineId: med.id, purchaseId: null as number | null, replayed: false };
      },
      { timeout: 30_000 }
    );

    const m = await db.medicine.findUniqueOrThrow({ where: { id: result.medicineId! }, include: { batches: true } });
    const isAdmin = canSeeCost(session);
    const purchase = result.purchaseId ? await purchaseResult(db, result.purchaseId, result.replayed) : null;
    return NextResponse.json(
      { ...redactMedicineForRole(m, isAdmin), purchase, replayed: result.replayed },
      { status: result.replayed ? 200 : 201 }
    );
  } catch (e) {
    return apiError(e);
  }
}

/** MED-00042 from this pharmacy's MED series; skips any code that was typed by hand. */
async function nextSku(tx: Prisma.TransactionClient, pharmacyId: number) {
  for (;;) {
    const sku = formatSku(await nextDocNumber(tx, pharmacyId, "MED"));
    if (!(await tx.medicine.findFirst({ where: { pharmacyId, sku } }))) return sku;
  }
}
