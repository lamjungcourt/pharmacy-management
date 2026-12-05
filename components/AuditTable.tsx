"use client";

// Read-only audit table (entries can never be edited or deleted).
export function AuditTable({ rows, showPharmacy }: { rows: any[]; showPharmacy?: boolean }) {
  return (
    <div style={{ overflowX: "auto" }}>
      <table className="auditTable">
        <thead>
          <tr>
            <th>Date &amp; time</th>{showPharmacy && <th>Pharmacy</th>}<th>Who</th><th>Role</th><th>Action</th><th>Item</th><th>Reason</th><th>Details</th><th>IP address</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>{new Date(r.createdAt).toLocaleString()}</td>
              {showPharmacy && <td>{r.pharmacy ? `${r.pharmacy.code} ${r.pharmacy.name}` : "Platform"}</td>}
              <td>{r.actorUsername ?? "—"}</td>
              <td>{r.actorRole ?? "—"}</td>
              <td><b>{r.action}</b></td>
              <td>{r.entity}{r.entityId ? ` #${r.entityId}` : ""}</td>
              <td>{r.reason ?? "—"}</td>
              <td className="muted">{r.metadata ? JSON.stringify(r.metadata) : "—"}</td>
              <td>{r.ip ?? "—"}</td>
            </tr>
          ))}
          {!rows.length && <tr><td colSpan={showPharmacy ? 9 : 8}>No entries yet.</td></tr>}
        </tbody>
      </table>
    </div>
  );
}
