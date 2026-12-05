// The pharmacy's own profile (name, PAN/VAT, address, logo, VAT rate...). Replaces the
// single-row ShopSettings: each pharmacy has its own. Field names are unchanged, so
// pages and prints that showed "settings" keep working.
import type { PrismaClient, Prisma } from "@prisma/client";

export const PHARMACY_PROFILE_SELECT = {
  id: true,
  code: true,
  name: true,
  panVat: true,
  regNo: true,
  email: true,
  address: true,
  phone: true,
  logoUrl: true,
  allowExpiredSales: true,
  vatRate: true,
  vatPricingMode: true,
  enforceMrpCeiling: true,
  unclassifiedVatRule: true,
} satisfies Prisma.PharmacySelect;

export async function getPharmacyProfile(client: PrismaClient | Prisma.TransactionClient, pharmacyId: number) {
  return client.pharmacy.findUnique({ where: { id: pharmacyId }, select: PHARMACY_PROFILE_SELECT });
}
