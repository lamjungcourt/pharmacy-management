"use client";
import { Fragment, useEffect, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { useLanguage } from "@/lib/i18n";
import { usePermissions } from "@/components/PermissionsProvider";

type PurchaseRef = {
  id: number;
  invoiceNo?: string | null;
  purchaseDate: string;
  supplier?: { id: number; name: string; company?: string | null } | null;
};
type PurchaseItemRow = {
  id: number;
  quantity: number;
  freeQuantity: number;
  purchaseRate?: number;
  sellingRate: number;
  purchase: PurchaseRef;
};
type Batch = {
  id: number;
  batchNumber: string;
  purchaseRate?: number;
  sellingRate: number;
  quantity: number;
  freeQuantity: number;
  expiryDate: string;
  supplier?: { id: number; name: string; company?: string | null; panNumber?: string | null; vatNumber?: string | null } | null;
  purchaseItems: PurchaseItemRow[];
};
type MedicineDetail = {
  id: number;
  name: string;
  genericName?: string | null;
  manufacturer?: string | null;
  category?: string | null;
  unit: string;
  sku: string;
  minStock: number;
  batches: Batch[];
};

export default function MedicineDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { t, digits, formatDate } = useLanguage();
  const { canSeeCost } = usePermissions();
  const [m, setM] = useState<MedicineDetail | null>(null);
  const [msg, setMsg] = useState("");

  useEffect(() => {
    fetch(`/api/medicines/${id}`)
      .then(async (r) => {
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          throw new Error(j.error ?? t("couldNotLoad"));
        }
        return r.json();
      })
      .then(setM)
      .catch((e) => setMsg(e.message));
  }, [id]);

  if (msg) return <section><p className="notice error">{msg}</p></section>;
  if (!m) return <section><p>{t("loadingEllipsis")}</p></section>;

  // Every supplier that has ever supplied ANY batch of this medicine, deduped — sourced from real
  // purchase history, not just each batch's current supplierId, so a batch resupplied from a second
  // supplier still shows both.
  const supplierMap = new Map<number, { name: string; company?: string | null }>();
  for (const b of m.batches) {
    if (b.supplier) supplierMap.set(b.supplier.id, b.supplier);
    for (const pi of b.purchaseItems) {
      if (pi.purchase.supplier) supplierMap.set(pi.purchase.supplier.id, pi.purchase.supplier);
    }
  }

  return (
    <section>
      <p><Link href="/medicines">{t("back")}</Link></p>
      <h1>{t("medicineDetails")}: {m.name}</h1>
      <div className="panel">
        <p>
          <b>{t("genericName")}:</b> {m.genericName || "—"} &nbsp; <b>{t("sku")}:</b> {m.sku} &nbsp;
          <b>{t("unitType")}:</b> {m.unit} &nbsp; <b>{t("minStock")}:</b> {digits(m.minStock)}
        </p>
        {supplierMap.size > 0 && (
          <p>
            <b>{t("suppliers")}:</b>{" "}
            {[...supplierMap.values()].map((s) => s.name + (s.company ? ` (${s.company})` : "")).join(", ")}
          </p>
        )}
      </div>

      <div className="panel">
        <h2>{t("batchesAndSuppliers")}</h2>
        <table>
          <thead>
            <tr>
              <th>{t("batch")}</th>
              <th>{t("expiry")}</th>
              <th>{t("qty")}</th>
              <th>{t("freeQuantity")}</th>
              {canSeeCost && <th>{t("buyRate")}</th>}
              <th>{t("mrp")}</th>
              <th>{t("supplierCol")}</th>
              <th>{t("invoiceCol")}</th>
            </tr>
          </thead>
          <tbody>
            {m.batches.map((b) => (
              <Fragment key={b.id}>
                <tr>
                  <td>{b.batchNumber}</td>
                  <td>{formatDate(b.expiryDate)}</td>
                  <td>{digits(b.quantity)}</td>
                  <td>{digits(b.freeQuantity ?? 0)}</td>
                  {canSeeCost && <td>{b.purchaseRate != null ? digits(b.purchaseRate) : "—"}</td>}
                  <td>{digits(b.sellingRate)}</td>
                  <td>{b.supplier ? b.supplier.name + (b.supplier.company ? ` (${b.supplier.company})` : "") : t("noSupplierRecorded")}</td>
                  <td>—</td>
                </tr>
                {b.purchaseItems.map((pi) => (
                  <tr key={`pi-${pi.id}`} style={{ color: "#667085", fontSize: "0.92em" }}>
                    <td colSpan={2} style={{ paddingLeft: 24 }}>↳ {formatDate(pi.purchase.purchaseDate, true)}</td>
                    <td>{digits(pi.quantity)}</td>
                    <td>{digits(pi.freeQuantity ?? 0)}</td>
                    {canSeeCost && <td>{pi.purchaseRate != null ? digits(pi.purchaseRate) : "—"}</td>}
                    <td>{digits(pi.sellingRate)}</td>
                    <td>{pi.purchase.supplier?.name ?? "—"}</td>
                    <td>{pi.purchase.invoiceNo || "—"}</td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
        </table>
        {m.batches.length === 0 && <p style={{ color: "#667085" }}>{t("noBatchesYet")}</p>}
      </div>
    </section>
  );
}
