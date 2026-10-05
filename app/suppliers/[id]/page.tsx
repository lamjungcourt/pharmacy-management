"use client";
import { useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { useLanguage } from "@/lib/i18n";
import { usePermissions } from "@/components/PermissionsProvider";

type Batch = {
  id: number;
  batchNumber: string;
  quantity: number;
  expiryDate: string;
  medicine: { id: number; name: string; sku: string };
};
type PurchaseItemRow = {
  id: number;
  quantity: number;
  freeQuantity: number;
  purchaseRate?: number;
  sellingRate: number;
  amount: number;
  medicine: { name: string };
  batch: { batchNumber: string };
};
type PurchaseRow = {
  id: number;
  invoiceNo?: string | null;
  purchaseDate: string;
  totalAmount: number;
  discount: number;
  vatAmount: number;
  netAmount: number;
  paidAmount: number;
  items: PurchaseItemRow[];
};
type PaymentRow = { id: number; amount: number; receiptNo?: string | null; note?: string | null; paidDate: string };
type SupplierDetail = {
  id: number;
  name: string;
  company?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  panNumber?: string | null;
  vatNumber?: string | null;
  dueAmount: number;
  batches: Batch[];
  purchases: PurchaseRow[];
  payments: PaymentRow[];
};

export default function SupplierDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { t, digits, formatDate } = useLanguage();
  const { canSeeCost } = usePermissions();
  const [s, setS] = useState<SupplierDetail | null>(null);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    fetch(`/api/suppliers/${id}`)
      .then(async (r) => {
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.error ?? t("couldNotLoad"));
        }
        return r.json();
      })
      .then(setS)
      .catch((e) => setMsg(e.message));
  }, [id]);

  if (msg) return <section><p className="notice error">{msg}</p></section>;
  if (!s) return <section><p>{t("loadingEllipsis")}</p></section>;

  // One row per medicine this supplier has ever supplied, deduped from the batches currently
  // pointing at this supplier (full per-invoice detail is in the purchase-history table below).
  const medicines = new Map<number, { name: string; sku: string; batches: string[] }>();
  for (const b of s.batches) {
    const cur = medicines.get(b.medicine.id) ?? { name: b.medicine.name, sku: b.medicine.sku, batches: [] };
    cur.batches.push(b.batchNumber);
    medicines.set(b.medicine.id, cur);
  }

  return (
    <section>
      <p><Link href="/suppliers">{t("back")}</Link></p>
      <h1>{t("supplierDetails")}: {s.name}</h1>
      <div className="panel">
        <p>
          <b>{t("companyLabel")}:</b> {s.company || "—"} &nbsp; <b>{t("phone")}:</b> {s.phone || "—"} &nbsp;
          <b>{t("emailLabel")}:</b> {s.email || "—"}
        </p>
        <p>
          <b>{t("address")}:</b> {s.address || "—"}
        </p>
        <p>
          <b>{t("panNumber")}:</b> {s.panNumber || "—"} &nbsp; <b>{t("vatNumber")}:</b> {s.vatNumber || "—"}
        </p>
        <p>
          <b>{t("dueBaki")}:</b>{" "}
          {s.dueAmount > 0 ? (
            <b style={{ color: "#c0392b" }}>Rs. {digits(s.dueAmount.toFixed(2))}</b>
          ) : s.dueAmount < 0 ? (
            <b style={{ color: "#27ae60" }}>{t("creditLabel")} Rs. {digits(Math.abs(s.dueAmount).toFixed(2))}</b>
          ) : (
            `Rs. ${digits("0.00")}`
          )}
        </p>
      </div>

      <div className="panel">
        <h2>{t("medicinesSuppliedBySupplier")}</h2>
        {medicines.size === 0 ? (
          <p style={{ color: "#667085" }}>{t("noBatchesYet")}</p>
        ) : (
          <table>
            <thead>
              <tr><th>{t("brandName")}</th><th>{t("sku")}</th><th>{t("batch")}</th></tr>
            </thead>
            <tbody>
              {[...medicines.values()].map((m) => (
                <tr key={m.sku}>
                  <td>{m.name}</td>
                  <td>{m.sku}</td>
                  <td>{m.batches.join(", ")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="panel">
        <h2>{t("purchaseInvoices")}</h2>
        {s.purchases.length === 0 ? (
          <p style={{ color: "#667085" }}>{t("noInvoicesYet")}</p>
        ) : (
          <table>
            <thead>
              <tr>
                <th>{t("dateCol")}</th>
                <th>{t("invoiceNoCol")}</th>
                <th>{t("itemsCol")}</th>
                {canSeeCost && <th>{t("purchaseRateCol")}</th>}
                <th>{t("total")}</th>
                <th>{t("netTotal")}</th>
                <th>{t("paidCol")}</th>
                <th>{t("dueCol")}</th>
              </tr>
            </thead>
            <tbody>
              {s.purchases.map((p) => (
                <tr key={p.id}>
                  <td>{formatDate(p.purchaseDate, true)}</td>
                  <td>{p.invoiceNo || "—"}</td>
                  <td>
                    {p.items
                      .map((it) => `${it.medicine.name} (${it.batch.batchNumber}) ×${digits(it.quantity)}`)
                      .join(", ")}
                  </td>
                  {canSeeCost && (
                    <td>
                      {p.items.map((it) => (it.purchaseRate != null ? digits(it.purchaseRate) : "—")).join(", ")}
                    </td>
                  )}
                  <td>Rs. {digits(p.totalAmount.toFixed(2))}</td>
                  <td>Rs. {digits(p.netAmount.toFixed(2))}</td>
                  <td>Rs. {digits(p.paidAmount.toFixed(2))}</td>
                  <td>
                    {p.netAmount - p.paidAmount > 0 ? (
                      <b style={{ color: "#c0392b" }}>Rs. {digits((p.netAmount - p.paidAmount).toFixed(2))}</b>
                    ) : (
                      "—"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="panel">
        <h2>{t("paymentHistory")}</h2>
        {s.payments.length === 0 ? (
          <p style={{ color: "#667085" }}>{t("noPaymentsYet")}</p>
        ) : (
          <table>
            <thead>
              <tr><th>{t("dateCol")}</th><th>{t("cashReceiptNo")}</th><th>{t("totalAmount")}</th></tr>
            </thead>
            <tbody>
              {s.payments.map((p) => (
                <tr key={p.id}>
                  <td>{formatDate(p.paidDate, true)}</td>
                  <td>{p.receiptNo || "—"}</td>
                  <td>Rs. {digits(p.amount.toFixed(2))}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
