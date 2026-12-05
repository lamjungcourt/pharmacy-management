"use client";
import { useEffect, useState } from "react";
import { AuditTable } from "@/components/AuditTable";

// Audit log of this pharmacy (Pharmacy Admin only). Entries can never be changed or deleted.
export default function AuditPage() {
  const [rows, setRows] = useState<any[]>([]);
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("/api/audit").then(async (r) => (r.ok ? setRows(await r.json()) : setErr((await r.json().catch(() => ({}))).error ?? "Could not load")));
  }, []);
  return (
    <section>
      <h1>Audit Log</h1>
      <div className="panel">
        <p className="muted">Every sign-in, password and user change in this pharmacy. Entries cannot be edited or deleted.</p>
        {err && <p className="notice error">{err}</p>}
        <AuditTable rows={rows} />
      </div>
    </section>
  );
}
