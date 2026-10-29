"use client";
import { useEffect, useState } from "react";
import { AuditTable } from "@/components/AuditTable";

export default function PlatformAuditPage() {
  const [rows, setRows] = useState<any[]>([]);
  useEffect(() => {
    fetch("/api/platform/audit").then((r) => (r.ok ? r.json() : [])).then(setRows);
  }, []);
  return (
    <section>
      <h1>Audit Log (platform)</h1>
      <div className="panel">
        <p className="muted">Sign-ins, password and account changes, and pharmacy changes across the platform. Entries cannot be edited or deleted. Pharmacy business activity is not shown here.</p>
        <AuditTable rows={rows} showPharmacy />
      </div>
    </section>
  );
}
