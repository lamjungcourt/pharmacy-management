import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { fromPaisa, toPaisa } from "@/lib/money";

function periodKey(d: Date, groupBy: "day" | "month" | "year") {
  const y = d.getFullYear();
  if (groupBy === "year") return `${y}`;
  const m = String(d.getMonth() + 1).padStart(2, "0");
  if (groupBy === "month") return `${y}-${m}`;
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export async function GET(req: Request) {
  try {
    // Profit (daily/monthly/yearly), cost-basis figures and supplier/customer dues all
    // live here. `middleware.ts` already blocks /reports and /api/reports for a Cashier,
    // but that must not be the *only* thing stopping a Cashier from reading this data —
    // the route checks for itself too, the same way medicine/purchase mutations do.
    const { db } = await requireTenant({ perm: [["reports", "view"], ["profit", "view"]] });
  const { searchParams } = new URL(req.url);
  const from = searchParams.get("from");
  const to = searchParams.get("to");
  const groupByParam = searchParams.get("groupBy");
  const groupBy = groupByParam === "month" ? "month" : groupByParam === "year" ? "year" : "day";

  // Default range: last 30 days (day view), last 12 months (month view), or last 5 years (year view) when nothing is specified.
  const now = new Date();
  let rangeFrom: Date;
  const rangeTo: Date = to ? new Date(to + "T23:59:59") : now;
  if (from) {
    rangeFrom = new Date(from);
  } else if (groupBy === "year") {
    rangeFrom = new Date(now.getFullYear() - 4, 0, 1);
  } else if (groupBy === "month") {
    rangeFrom = new Date(now.getFullYear(), now.getMonth() - 11, 1);
  } else {
    rangeFrom = new Date(now);
    rangeFrom.setDate(rangeFrom.getDate() - 29);
    rangeFrom.setHours(0, 0, 0, 0);
  }

  const dateFilter = { gte: rangeFrom, lte: rangeTo };

  const sales = await db.sale.findMany({
    where: { cancelled: false, saleDate: dateFilter },
    include: { items: { include: { medicine: true } } },
  });

  const purchases = await db.purchase.findMany({
    where: { purchaseDate: dateFilter, status: { not: "CANCELLED" } },
    include: { supplier: true },
  });

  const purchaseReturns = await db.purchaseReturn.findMany({
    where: { returnDate: dateFilter },
  });

  // Money actually paid to suppliers in the period (by payment date), voided excluded.
  const supplierPayments = await db.supplierPayment.findMany({
    where: { status: "ACTIVE", paidDate: dateFilter },
    select: { amount: true, method: true },
  });
  const paymentsByMethodP = new Map<string, number>();
  for (const p of supplierPayments) {
    const k = p.method ?? "UNRECORDED";
    paymentsByMethodP.set(k, (paymentsByMethodP.get(k) ?? 0) + toPaisa(p.amount));
  }

  // RC3.1: summed in paisa, so the report equals the sum of the invoices exactly.
  const totalRevenue = fromPaisa(sales.reduce((s, x) => s + toPaisa(x.total), 0));
  const totalDiscount = fromPaisa(sales.reduce((s, x) => s + toPaisa(x.discount), 0));
  const totalTax = fromPaisa(sales.reduce((s, x) => s + toPaisa(x.tax), 0));
  const totalProfit = sales.reduce(
    (s, x) => s + x.items.reduce((p, i) => p + (i.sellingRate - i.purchaseRate) * i.quantity, 0),
    0
  );
  // For purchases made in the period: how much of them is settled / still unpaid today.
  const outstandingP = (x: { totalAmount: number; paidAmount: number; returnedAmount: number }) =>
    Math.max(0, toPaisa(x.totalAmount) - toPaisa(x.paidAmount) - toPaisa(x.returnedAmount));
  const totalPurchaseAmount = fromPaisa(purchases.reduce((s, x) => s + toPaisa(x.totalAmount), 0));
  const totalPurchasePaid = fromPaisa(purchases.reduce((s, x) => s + toPaisa(x.paidAmount), 0));
  const totalPurchaseDue = fromPaisa(purchases.reduce((s, x) => s + outstandingP(x), 0));
  const totalPurchaseReturned = fromPaisa(purchaseReturns.reduce((s, x) => s + toPaisa(x.totalAmount), 0));

  // Sales grouped by day/month
  const salesByPeriod = new Map<string, { period: string; bills: number; revenue: number; profit: number }>();
  for (const sale of sales) {
    const key = periodKey(sale.saleDate, groupBy);
    const row = salesByPeriod.get(key) ?? { period: key, bills: 0, revenue: 0, profit: 0 };
    row.bills += 1;
    row.revenue = fromPaisa(toPaisa(row.revenue) + toPaisa(sale.total));
    row.profit += sale.items.reduce((p, i) => p + (i.sellingRate - i.purchaseRate) * i.quantity, 0);
    salesByPeriod.set(key, row);
  }

  // Purchases grouped by day/month
  const purchasesByPeriod = new Map<string, { period: string; count: number; amount: number; paid: number; due: number }>();
  for (const p of purchases) {
    const key = periodKey(p.purchaseDate, groupBy);
    const row = purchasesByPeriod.get(key) ?? { period: key, count: 0, amount: 0, paid: 0, due: 0 };
    row.count += 1;
    row.amount = fromPaisa(toPaisa(row.amount) + toPaisa(p.totalAmount));
    row.paid = fromPaisa(toPaisa(row.paid) + toPaisa(p.paidAmount));
    row.due = fromPaisa(toPaisa(row.due) + outstandingP(p));
    purchasesByPeriod.set(key, row);
  }

  const byMedicine = new Map<string, { name: string; quantity: number; revenue: number }>();
  for (const sale of sales) {
    for (const item of sale.items) {
      const key = item.medicine.name;
      const row = byMedicine.get(key) ?? { name: key, quantity: 0, revenue: 0 };
      row.quantity += item.quantity;
      row.revenue += item.amount;
      byMedicine.set(key, row);
    }
  }
  const topMedicines = [...byMedicine.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 10);

  const batches = await db.medicineBatch.findMany({ include: { medicine: true } });
  const lowStock = batches.filter((b) => b.quantity <= b.medicine.minStock);
  const expired = batches.filter((b) => b.expiryDate < now && b.quantity > 0);
  const expiringSoon = batches.filter(
    (b) => b.expiryDate >= now && b.expiryDate.getTime() - now.getTime() <= 90 * 86400000 && b.quantity > 0
  );

  // As of now (not limited to the period): every supplier's reconciled balance,
  // archived suppliers included. Positive = payable, negative = advance.
  const supplierDues = (
    await db.supplier.findMany({
      where: { dueAmount: { not: 0 } },
      select: { id: true, name: true, dueAmount: true, isActive: true },
      orderBy: { dueAmount: "desc" },
    })
  ).map((s) => ({
    ...s,
    payable: fromPaisa(Math.max(0, toPaisa(s.dueAmount))),
    advance: fromPaisa(Math.max(0, -toPaisa(s.dueAmount))),
  }));

  // Aged payables (as of now): unpaid purchases by age, plus unpaid opening balances.
  const openPurchases = await db.purchase.findMany({
    where: { status: { not: "CANCELLED" }, supplierId: { not: null } },
    select: { purchaseDate: true, totalAmount: true, paidAmount: true, returnedAmount: true },
  });
  const agingP = { opening: 0, d0_30: 0, d31_60: 0, d61_90: 0, d90plus: 0 };
  for (const p of openPurchases) {
    const due = outstandingP(p);
    if (!due) continue;
    const days = Math.floor((now.getTime() - p.purchaseDate.getTime()) / 86400000);
    if (days <= 30) agingP.d0_30 += due;
    else if (days <= 60) agingP.d31_60 += due;
    else if (days <= 90) agingP.d61_90 += due;
    else agingP.d90plus += due;
  }
  const openingRows = await db.supplier.findMany({ where: { openingBalance: { gt: 0 } }, select: { id: true, openingBalance: true } });
  if (openingRows.length) {
    const openingAlloc = await db.supplierPaymentAllocation.groupBy({ by: ["supplierId"], where: { purchaseId: null, releasedAt: null }, _sum: { amount: true } });
    const allocBy = new Map(openingAlloc.map((a) => [a.supplierId, toPaisa(a._sum.amount ?? 0)]));
    for (const s of openingRows) agingP.opening += Math.max(0, toPaisa(s.openingBalance) - (allocBy.get(s.id) ?? 0));
  }
  const customerDues = await db.customer.findMany({
    where: { dueAmount: { not: 0 } },
    select: { id: true, name: true, dueAmount: true },
    orderBy: { dueAmount: "desc" },
  });

  return NextResponse.json({
    groupBy,
    from: rangeFrom,
    to: rangeTo,
    summary: {
      billCount: sales.length,
      totalRevenue,
      totalDiscount,
      totalTax,
      totalProfit,
      purchaseCount: purchases.length,
      totalPurchaseAmount,
      // Of the purchases made in this period: amount settled so far (payments and
      // supplier advance applied) and amount still unpaid today.
      totalPurchasePaid,
      totalPurchaseDue,
      totalPurchaseReturned,
      // Supplier payments actually made in this period (by payment date).
      supplierPaymentCount: supplierPayments.length,
      totalSupplierPayments: fromPaisa([...paymentsByMethodP.values()].reduce((s, v) => s + v, 0)),
      supplierPaymentsByMethod: Object.fromEntries([...paymentsByMethodP.entries()].map(([k, v]) => [k, fromPaisa(v)])),
      // As of now, all suppliers: owed to suppliers / advance held by suppliers.
      totalSupplierDue: fromPaisa(supplierDues.reduce((s, x) => s + toPaisa(x.payable), 0)),
      totalSupplierAdvance: fromPaisa(supplierDues.reduce((s, x) => s + toPaisa(x.advance), 0)),
      totalCustomerDue: customerDues.reduce((s, x) => s + x.dueAmount, 0),
    },
    salesByPeriod: [...salesByPeriod.values()].sort((a, b) => a.period.localeCompare(b.period)),
    purchasesByPeriod: [...purchasesByPeriod.values()].sort((a, b) => a.period.localeCompare(b.period)),
    topMedicines,
    lowStock: lowStock.map((b) => ({ medicine: b.medicine.name, batch: b.batchNumber, quantity: b.quantity, minStock: b.medicine.minStock })),
    expired: expired.map((b) => ({ medicine: b.medicine.name, batch: b.batchNumber, quantity: b.quantity, expiryDate: b.expiryDate })),
    expiringSoon: expiringSoon.map((b) => ({ medicine: b.medicine.name, batch: b.batchNumber, quantity: b.quantity, expiryDate: b.expiryDate })),
    supplierDues,
    supplierAging: {
      opening: fromPaisa(agingP.opening),
      d0_30: fromPaisa(agingP.d0_30),
      d31_60: fromPaisa(agingP.d31_60),
      d61_90: fromPaisa(agingP.d61_90),
      d90plus: fromPaisa(agingP.d90plus),
    },
    customerDues,
  });
  } catch (e) {
    return apiError(e);
  }
}
