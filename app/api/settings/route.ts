import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { getPharmacyProfile, PHARMACY_PROFILE_SELECT } from "@/lib/pharmacy-profile";

const MAX_LOGO_BYTES = 5 * 1024 * 1024; // 5MB decoded

// The signed-in user's own pharmacy profile.
export async function GET() {
  try {
    const { db, pharmacyId } = await requireTenant({ access: "read" });
    const settings = await getPharmacyProfile(db, pharmacyId);
    return NextResponse.json(settings ?? {});
  } catch (e) {
    return apiError(e);
  }
}

export async function PUT(req: Request) {
  try {
    const { db, pharmacyId } = await requireTenant({ admin: true });
    const b = await req.json();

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
      vatRate: Number(b.vatRate ?? 0),
    };

    // Only the caller's own pharmacy; its code and status are not editable here.
    const settings = await db.pharmacy.update({ where: { id: pharmacyId }, data, select: PHARMACY_PROFILE_SELECT });
    return NextResponse.json(settings);
  } catch (e) {
    return apiError(e);
  }
}
