import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { getPharmacyProfile, PHARMACY_PROFILE_SELECT } from "@/lib/pharmacy-profile";
import { isValidVatRate } from "@/lib/vat";
import { audit } from "@/lib/audit";

const MAX_LOGO_BYTES = 5 * 1024 * 1024; // 5MB decoded

// The signed-in user's own pharmacy profile.
export async function GET() {
  try {
    const { db, pharmacyId } = await requireTenant({ access: "read" });
    const settings = await getPharmacyProfile(db, pharmacyId);
    // RC3.1: how many active medicines still have no VAT classification.
    const unclassifiedMedicines = await db.medicine.count({ where: { isActive: true, vatExempt: null } });
    return NextResponse.json(settings ? { ...settings, unclassifiedMedicines } : {});
  } catch (e) {
    return apiError(e);
  }
}

export async function PUT(req: Request) {
  try {
    const session = await requireTenant({ admin: true });
    const { db, pharmacyId } = session;
    const b = await req.json();
    // RC3: tax settings are validated (a typo must never become a VAT rate) and audited.
    const vatRate = b.vatRate === undefined || b.vatRate === null || b.vatRate === "" ? 0 : Number(b.vatRate);
    if (!isValidVatRate(vatRate)) {
      const e = new Error("VAT rate must be a number from 0 to 100 with at most 2 decimals") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    if (b.unclassifiedVatRule !== undefined && !["BLOCK", "TAXABLE", "EXEMPT"].includes(b.unclassifiedVatRule)) {
      const e = new Error("Rule for unclassified medicines must be BLOCK, TAXABLE or EXEMPT") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    if (b.vatPricingMode !== undefined && b.vatPricingMode !== "EXCLUSIVE" && b.vatPricingMode !== "INCLUSIVE") {
      const e = new Error("VAT pricing must be EXCLUSIVE (VAT added on top) or INCLUSIVE (prices include VAT)") as Error & { status?: number };
      e.status = 400;
      throw e;
    }

    if (!b.name || !String(b.name).trim()) {
      const e = new Error("Pharmacy name is required") as Error & { status?: number };
      e.status = 400;
      throw e;
    }

    if (b.logoUrl) {
      const isDataUrl = /^data:image\/(png|jpe?g|webp|svg\+xml);base64,/.test(b.logoUrl);
      if (!isDataUrl) {
        const e = new Error("Logo must be an uploaded image") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
      const approxBytes = (b.logoUrl.length * 3) / 4;
      if (approxBytes > MAX_LOGO_BYTES) {
        const e = new Error("Logo image is too large. Please use an image under ~5MB.") as Error & { status?: number };
        e.status = 400;
        throw e;
      }
    }

    const data = {
      name: String(b.name).trim(),
      panVat: b.panVat ?? null,
      regNo: b.regNo ?? null,
      email: b.email ?? null,
      address: b.address ?? null,
      phone: b.phone ?? null,
      logoUrl: b.logoUrl ?? null,
      allowExpiredSales: Boolean(b.allowExpiredSales),
      vatRate,
      ...(b.vatPricingMode !== undefined ? { vatPricingMode: b.vatPricingMode as "EXCLUSIVE" | "INCLUSIVE" } : {}),
      ...(b.enforceMrpCeiling !== undefined ? { enforceMrpCeiling: Boolean(b.enforceMrpCeiling) } : {}),
      ...(b.unclassifiedVatRule !== undefined ? { unclassifiedVatRule: b.unclassifiedVatRule as "BLOCK" | "TAXABLE" | "EXEMPT" } : {}),
    };

    // Only the caller's own pharmacy; its code and status are not editable here.
    const settings = await db.$transaction(async (tx) => {
      const before = await getPharmacyProfile(tx, pharmacyId);
      const after = await tx.pharmacy.update({ where: { id: pharmacyId }, data, select: PHARMACY_PROFILE_SELECT });
      const keys = ["vatRate", "vatPricingMode", "enforceMrpCeiling", "allowExpiredSales", "unclassifiedVatRule"] as const;
      const changed = keys.filter((k) => before && before[k] !== after[k]);
      if (changed.length) {
        await audit(tx, {
          pharmacyId, actor: { id: session.id, username: session.username, role: session.role }, category: "BUSINESS", action: "TAX_PRICING_SETTINGS_CHANGED",
          entity: "Pharmacy", entityId: pharmacyId,
          metadata: Object.fromEntries(changed.map((k) => [k, { before: before![k], after: after[k] }])),
          request: req,
        });
      }
      return after;
    });
    return NextResponse.json(settings);
  } catch (e) {
    return apiError(e);
  }
}
