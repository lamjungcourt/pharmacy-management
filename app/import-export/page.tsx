"use client";
import { useEffect, useMemo, useState } from "react";
import { allows, type ModuleKey, type Permissions } from "@/lib/permissions";

// Import (Pharmacy Admin) and Export (anyone with the Export permission).
// Import: template -> upload -> preview (nothing saved) -> import in one step, or cancel.

type Dataset = "MEDICINES" | "SUPPLIERS" | "CUSTOMERS" | "PURCHASES";
const DATASETS: { key: Dataset; label: string; about: string }[] = [
  { key: "MEDICINES", label: "Medicines & Stock", about: "New medicines, opening stock, or purchases (rows with Supplier + Invoice Number become one purchase, exactly like the Purchases page)." },
  { key: "PURCHASES", label: "Purchases (lines)", about: "Purchase invoices for medicines that already exist, with an optional amount paid at purchase." },
  { key: "SUPPLIERS", label: "Suppliers", about: "Suppliers with their opening balance (amount you already owe)." },
  { key: "CUSTOMERS", label: "Customers", about: "Customers with their opening balance (amount they already owe)." },
];
// Columns shown in the preview table for each dataset.
const PREVIEW_COLS: Record<Dataset, [string, string][]> = {
  MEDICINES: [["name", "Medicine Name"], ["batchNumber", "Batch No."], ["quantity", "Quantity"], ["freeQuantity", "Free Qty"], ["sku", "SKU"], ["expiryDate", "Expiry Date"], ["supplier", "Supplier"], ["invoiceNo", "Invoice"]],
  PURCHASES: [["supplier", "Supplier"], ["invoiceNo", "Invoice"], ["medicineName", "Medicine Name"], ["sku", "SKU"], ["batchNumber", "Batch No."], ["quantity", "Quantity"], ["freeQuantity", "Free Qty"], ["expiryDate", "Expiry Date"]],
  SUPPLIERS: [["name", "Supplier Name"], ["phone", "Phone"], ["pan", "PAN"], ["openingBalance", "Opening Balance"]],
  CUSTOMERS: [["name", "Customer Name"], ["phone", "Phone"], ["openingBalance", "Opening Balance"]],
};
const EXPORTS: { key: string; label: string; module: ModuleKey; dated: boolean; note?: string }[] = [
  { key: "medicines", label: "Medicines & Stock", module: "medicines", dated: false, note: "can be imported again (opening stock)" },
  { key: "stock", label: "Stock (current)", module: "stock", dated: false },
  { key: "stock-movements", label: "Stock Movements", module: "stock", dated: true },
  { key: "purchases", label: "Purchases", module: "purchases", dated: true },
  { key: "purchase-returns", label: "Purchase Returns", module: "purchaseReturns", dated: true },
  { key: "suppliers", label: "Suppliers", module: "suppliers", dated: false },
  { key: "supplier-payments", label: "Supplier Payments & Allocations", module: "supplierPayments", dated: true },
  { key: "sales", label: "Sales", module: "salesHistory", dated: true },
  { key: "sales-returns", label: "Sales Returns", module: "returns", dated: true },
  { key: "customers", label: "Customers", module: "customers", dated: false },
];
const STATUS: Record<string, { label: string; cls: string }> = {
  OK: { label: "✅ OK", cls: "badge ok" },
  DUPLICATE: { label: "⚠ Duplicate", cls: "badge warn" },
  ERROR: { label: "❌ Error", cls: "badge void" },
};
const CREATE_LABEL: Record<string, string> = {
  medicines: "new medicines", suppliers: "new suppliers", customers: "new customers", purchases: "purchases", openingStockRows: "opening-stock rows",
};
const JOB_STATUS: Record<string, string> = { PREVIEW: "Preview (not imported)", COMMITTED: "Imported", CANCELLED: "Cancelled", FAILED: "Failed — nothing saved" };

export default function ImportExportPage() {
  const [me, setMe] = useState<{ role: string; permissions: Permissions } | null>(null);
  useEffect(() => {
    fetch("/api/auth/me").then((r) => (r.ok ? r.json() : null)).then(setMe);
  }, []);
  if (!me) return <section><h1>Import / Export</h1><p>Loading…</p></section>;
  const admin = me.role === "PHARMACY_ADMIN";
  return (
    <section>
      <h1>Import / Export</h1>
      {admin && <ImportPanel />}
      <ExportPanel permissions={me.permissions} />
    </section>
  );
}

function ImportPanel() {
  const [dataset, setDataset] = useState<Dataset>("MEDICINES");
  const [file, setFile] = useState<File | null>(null);
  const [createMissing, setCreateMissing] = useState(false);
  const [fillEmpty, setFillEmpty] = useState(false);
  const [job, setJob] = useState<any>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [filter, setFilter] = useState<"ALL" | "ERROR" | "DUPLICATE" | "OK">("ALL");
  const [history, setHistory] = useState<any[]>([]);
  const [inputKey, setInputKey] = useState(0);
  const loadHistory = () => fetch("/api/import").then((r) => (r.ok ? r.json() : [])).then(setHistory);
  useEffect(() => {
    loadHistory();
  }, []);

  async function preview(e: React.FormEvent) {
    e.preventDefault();
    if (!file) return setMsg({ ok: false, text: "Choose a .xlsx or .csv file first." });
    setBusy(true);
    setMsg(null);
    setJob(null);
    const form = new FormData();
    form.set("dataset", dataset);
    form.set("file", file);
    if (createMissing) form.set("createMissingSuppliers", "true");
    if (fillEmpty) form.set("updateEmptyFields", "true");
    const r = await fetch("/api/import", { method: "POST", body: form });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    if (!r.ok) return setMsg({ ok: false, text: j.error ?? "The file could not be read." });
    setJob(j);
    setFilter(j.summary.errors ? "ERROR" : "ALL");
    loadHistory();
  }

  async function commit(validRowsOnly: boolean, confirmReupload = false) {
    if (!job) return;
    setBusy(true);
    setMsg(null);
    const r = await fetch(`/api/import/${job.id}/commit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ validRowsOnly, confirmReupload }) });
    const j = await r.json().catch(() => ({}));
    setBusy(false);
    if (r.status === 409 && j.code === "REUPLOAD_CONFIRM") {
      if (confirm(`${j.error}\n\nImport it again?`)) return commit(validRowsOnly, true);
      return;
    }
    if (!r.ok) {
      setMsg({ ok: false, text: j.error ?? "Import failed. Nothing was saved." });
      loadHistory();
      return;
    }
    const res = j.result ?? {};
    const parts = [
      res.medicinesCreated?.length ? `${res.medicinesCreated.length} medicine(s) added` : "",
      res.medicinesUpdated?.length ? `${res.medicinesUpdated.length} medicine(s) completed` : "",
      res.stockTransactions?.length ? `${res.stockTransactions.length} opening-stock line(s)` : "",
      res.purchases?.length ? `${res.purchases.length} purchase(s) recorded` : "",
      res.suppliersCreated?.length ? `${res.suppliersCreated.length} supplier(s) added` : "",
      res.customersCreated?.length ? `${res.customersCreated.length} customer(s) added` : "",
    ].filter(Boolean);
    setMsg({ ok: true, text: `✅ Import #${j.id} saved: ${parts.join(", ") || "nothing new to add"}.` });
    setJob(j);
    setFile(null);
    setInputKey((k) => k + 1);
    loadHistory();
  }

  async function cancel() {
    if (!job) return;
    await fetch(`/api/import/${job.id}/cancel`, { method: "POST" });
    setJob(null);
    setMsg({ ok: true, text: "Preview discarded. Nothing was imported." });
    loadHistory();
  }

  async function open(id: number) {
    const r = await fetch(`/api/import/${id}`);
    if (r.ok) {
      const j = await r.json();
      setJob(j);
      setDataset(j.dataset);
      setFilter("ALL");
      setMsg(null);
    }
  }

  const ds = DATASETS.find((d) => d.key === dataset)!;
  const s = job?.summary;
  const rows: any[] = useMemo(() => (job?.rows ?? []).filter((r: any) => filter === "ALL" || r.status === filter), [job, filter]);
  const cols = PREVIEW_COLS[(job?.dataset as Dataset) ?? dataset];
  const canPick = dataset === "MEDICINES" || dataset === "PURCHASES";

  return (
    <div className="panel">
      <h2>Import from Excel / CSV</h2>
      <form className="medGrid" onSubmit={preview}>
        <label>
          What to import
          <select value={dataset} onChange={(e) => { setDataset(e.target.value as Dataset); setJob(null); setMsg(null); }} name="dataset">
            {DATASETS.map((d) => <option key={d.key} value={d.key}>{d.label}</option>)}
          </select>
        </label>
        <label style={{ gridColumn: "span 2" }}>
          File (.xlsx or .csv, up to 5 MB / 5,000 rows)
          <input key={inputKey} type="file" name="file" accept=".xlsx,.csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
        </label>
        <div className="formActions" style={{ alignItems: "flex-end" }}>
          <button disabled={busy || !file}>{busy && !job ? "Reading…" : "Upload & preview"}</button>
        </div>
        <p className="muted" style={{ gridColumn: "1 / -1" }}>
          {ds.about} Template: <a href={`/api/import/template/${dataset}?format=xlsx`}>Excel</a> · <a href={`/api/import/template/${dataset}?format=csv`}>CSV</a> (the Excel template has a Help sheet explaining every column).
        </p>
        {canPick && (
          <label style={{ flexDirection: "row", alignItems: "center", gridColumn: "span 2", fontWeight: 500 }}>
            <input type="checkbox" checked={createMissing} onChange={(e) => setCreateMissing(e.target.checked)} style={{ width: "auto" }} /> Create missing suppliers
          </label>
        )}
        {dataset === "MEDICINES" && (
          <label style={{ flexDirection: "row", alignItems: "center", gridColumn: "span 2", fontWeight: 500 }}>
            <input type="checkbox" checked={fillEmpty} onChange={(e) => setFillEmpty(e.target.checked)} style={{ width: "auto" }} /> Existing medicines: fill empty fields only (never overwrite)
          </label>
        )}
      </form>
      {msg && <p className={msg.ok ? "notice" : "notice error"}>{msg.text}</p>}

      {job && (
        <div data-testid="import-preview" style={{ marginTop: 16 }}>
          <h3>
            {job.status === "PREVIEW" ? "Preview" : `Import #${job.id}`} — {job.fileName} <span className="badge">{JOB_STATUS[job.status] ?? job.status}</span>
          </h3>
          <p className="muted" data-testid="import-summary">
            {s.rows} row(s): <b>{s.ok} OK</b>, <b>{s.errors} with errors</b>, <b>{s.duplicates} duplicate(s)</b>
            {s.warnings ? `, ${s.warnings} warning(s)` : ""}
            {s.stockUnits ? ` · stock to add: ${s.stockUnits} unit(s)` : ""}
            {s.purchaseTotal ? ` · purchases total Rs. ${Number(s.purchaseTotal).toFixed(2)} (added to supplier dues)` : ""}
            {Object.entries(s.willCreate ?? {}).filter(([, n]) => Number(n) > 0).map(([k, n]) => ` · ${CREATE_LABEL[k] ?? k}: ${n}`).join("")}
          </p>
          {s.alreadyImported && job.status === "PREVIEW" && (
            <p className="notice warn">⚠ This exact file was already imported (import #{s.alreadyImported.jobId}). You will be asked to confirm before importing it again.</p>
          )}
          {s.unknownColumns?.length > 0 && <p className="notice warn">Columns not used (unknown heading): {s.unknownColumns.join(", ")}</p>}
          {job.failureReason && <p className="notice error">{job.failureReason}</p>}
          <div className="filterRow">
            {(["ALL", "ERROR", "DUPLICATE", "OK"] as const).map((f) => (
              <button key={f} type="button" className={filter === f ? "chip active" : "chip"} onClick={() => setFilter(f)}>
                {f === "ALL" ? `All (${s.rows})` : f === "ERROR" ? `❌ Errors (${s.errors})` : f === "DUPLICATE" ? `⚠ Duplicates (${s.duplicates})` : `✅ OK (${s.ok})`}
              </button>
            ))}
          </div>
          <div style={{ overflowX: "auto" }}>
            <table className="importTable">
              <thead><tr><th>Row</th>{cols.map(([, h]) => <th key={h}>{h}</th>)}<th>Status</th><th>Message</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.rowNo}>
                    <td>{r.rowNo}</td>
                    {cols.map(([k]) => <td key={k}>{r.values[k] ?? ""}</td>)}
                    <td><span className={STATUS[r.status].cls}>{STATUS[r.status].label}</span></td>
                    <td className="msg">
                      {r.messages.map((m: string, i: number) => <div key={`m${i}`} style={{ color: "#b42318" }}>{m}</div>)}
                      {r.warnings.map((m: string, i: number) => <div key={`w${i}`} style={{ color: "#b54708" }}>{m}</div>)}
                      {r.status !== "ERROR" && r.action && <div className="muted">{r.action}</div>}
                    </td>
                  </tr>
                ))}
                {rows.length === 0 && <tr><td colSpan={cols.length + 3} className="muted">No rows in this filter.</td></tr>}
              </tbody>
            </table>
          </div>
          {job.status === "PREVIEW" && (
            <div className="formActions">
              {s.errors === 0 ? (
                <button disabled={busy || s.ok === 0} onClick={() => commit(false)}>{busy ? "Importing…" : `Import ${s.ok} row(s)`}</button>
              ) : (
                <button disabled={busy || s.ok === 0} onClick={() => commit(true)}>{busy ? "Importing…" : `Import valid rows only (${s.ok})`}</button>
              )}
              <button type="button" className="ghost" disabled={busy} onClick={cancel}>Cancel</button>
              <span className="muted" style={{ alignSelf: "center" }}>
                Everything is saved together in one step, or nothing is. Rows with errors or duplicates are never imported.
              </span>
            </div>
          )}
        </div>
      )}

      <h3 style={{ marginTop: 24 }}>Import history</h3>
      <table>
        <thead><tr><th>#</th><th>Date</th><th>Data</th><th>File</th><th>Rows</th><th>Status</th><th>By</th><th></th></tr></thead>
        <tbody>
          {history.map((h) => (
            <tr key={h.id}>
              <td>{h.id}</td>
              <td>{new Date(h.createdAt).toLocaleString()}</td>
              <td>{h.datasetLabel}</td>
              <td>{h.fileName}</td>
              <td>{h.summary.ok} OK / {h.summary.errors} err / {h.summary.duplicates} dup</td>
              <td>{JOB_STATUS[h.status] ?? h.status}</td>
              <td>{h.createdBy}</td>
              <td><button className="ghost" onClick={() => open(h.id)}>View</button></td>
            </tr>
          ))}
          {history.length === 0 && <tr><td colSpan={8} className="muted">No imports yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}

function ExportPanel({ permissions }: { permissions: Permissions }) {
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const list = EXPORTS.filter((e) => allows(permissions, e.module, "view"));
  const q = (e: (typeof EXPORTS)[number], format: string) => {
    const p = new URLSearchParams({ format });
    if (e.dated && from) p.set("from", from);
    if (e.dated && to) p.set("to", to);
    return `/api/export/${e.key}?${p}`;
  };
  if (!allows(permissions, "export", "view")) {
    return <div className="panel"><h2>Export</h2><p className="muted">Exporting is not enabled for your account. Ask your Pharmacy Admin.</p></div>;
  }
  return (
    <div className="panel">
      <h2>Export to Excel / CSV</h2>
      <div className="medGrid">
        <label>From (dated lists)<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} name="exportFrom" /></label>
        <label>To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} name="exportTo" /></label>
      </div>
      <p className="muted">Only your pharmacy's data, only what your account may view. The date range applies to purchases, sales, returns, payments and stock movements.</p>
      <table>
        <thead><tr><th>Data</th><th>Download</th></tr></thead>
        <tbody>
          {list.map((e) => (
            <tr key={e.key}>
              <td>{e.label}{e.dated ? <span className="muted"> (date range)</span> : null}{e.note ? <span className="muted"> — {e.note}</span> : null}</td>
              <td className="rowActions">
                <a className="ghost" href={q(e, "xlsx")} data-testid={`export-${e.key}-xlsx`}>⬇️ Excel</a>{" "}
                <a className="ghost" href={q(e, "csv")} data-testid={`export-${e.key}-csv`}>⬇️ CSV</a>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
