import { apiError } from "@/lib/api-error";
import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { canSeeCost } from "@/lib/authz";
import { fromPaisa, toPaisa } from "@/lib/money";

export async function GET() {
  try {
  const session = await requireTenant({ perm: ["dashboard", "view"] });
  const db = session.db;
  const admin = canSeeCost(session);
  const now = new Date();
  const startOfDay = new Date(now);
  startOfDay.setHours(0, 0, 0, 0);
  const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

  const batches = await db.medicineBatch.findMany({ include: { medicine: true } });
  const low = batches.filter((b) => b.quantity <= b.medicine.minStock);
  const expired = batches.filter((b) => b.expiryDate < now && b.quantity > 0);
  const soon = batches.filter(
    (b) => b.expiryDate >= now && b.expiryDate.getTime() - now.getTime() <= 90 * 86400000 && b.quantity > 0
  );

  const todaySales = await db.sale.findMany({
    where: { saleDate: { gte: startOfDay }, cancelled: false },
    include: { items: true },
  });
  const monthSales = await db.sale.findMany({
    where: { saleDate: { gte: startOfMonth }, cancelled: false },
    include: { items: true },
  });
  const todayPurchases = await db.purchase.findMany({ where: { purchaseDate: { gte: startOfDay }, status: { not: "CANCELLED" } } });
  const monthPurchases = await db.purchase.findMany({ where: { purchaseDate: { gte: startOfMonth }, status: { not: "CANCELLED" } } });

  const totalStock = batches.reduce((s, b) => s + b.quantity, 0);
  const stockValue = batches.reduce((s, b) => s + b.quantity * b.purchaseRate, 0);
  const profitOf = (sales: typeof todaySales) =>
    sales.reduce((s, x) => s + x.items.reduce((p, i) => p + (i.sellingRate - i.purchaseRate) * i.quantity, 0), 0);

  // Supplier.dueAmount is the cached ledger balance (reconciled; positive = payable,
  // negative = advance). Every supplier is included, archived ones too, because an
  // archived supplier can still be owed money. Payable and advance are summed
  // separately so an advance with one supplier never hides a debt to another.
  const supplierBalances = admin ? await db.supplier.findMany({ select: { dueAmount: true } }) : [];
  const supplierPayableP = supplierBalances.reduce((s, x) => s + Math.max(0, toPaisa(x.dueAmount)), 0);
  const supplierAdvanceP = supplierBalances.reduce((s, x) => s + Math.max(0, -toPaisa(x.dueAmount)), 0);
  const customerDueAgg = await db.customer.aggregate({ _sum: { dueAmount: true } });

  return NextResponse.json({
    todaySales: todaySales.reduce((s, x) => s + x.total, 0),
    todayBills: todaySales.length,
    // Profit, cost-basis stock value, and purchase spend are cost/profit-derived
    // figures — never sent to a non-admin session, per the server-side enforcement
    // requirement, not merely hidden in the dashboard UI.
    todayProfit: admin ? profitOf(todaySales) : null,
    todayPurchases: admin ? todayPurchases.reduce((s, x) => s + x.totalAmount, 0) : null,
    todayPurchaseCount: admin ? todayPurchases.length : null,
    monthSales: monthSales.reduce((s, x) => s + x.total, 0),
    monthBills: monthSales.length,
    monthProfit: admin ? profitOf(monthSales) : null,
    monthPurchases: admin ? monthPurchases.reduce((s, x) => s + x.totalAmount, 0) : null,
    monthPurchaseCount: admin ? monthPurchases.length : null,
    totalMedicines: await db.medicine.count(),
    totalStock,
    stockValue: admin ? stockValue : null,
    lowStock: low.length,
    expired: expired.length,
    expiringSoon: soon.length,
    // totalSupplierDue kept for compatibility: it is the payable total.
    totalSupplierDue: admin ? fromPaisa(supplierPayableP) : null,
    totalSupplierPayable: admin ? fromPaisa(supplierPayableP) : null,
    totalSupplierAdvance: admin ? fromPaisa(supplierAdvanceP) : null,
    totalCustomerDue: customerDueAgg._sum.dueAmount ?? 0,
  });
  } catch (e) {
    return apiError(e);
  }
}
