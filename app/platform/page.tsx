"use client";
import { useEffect, useState } from "react";
import Link from "next/link";

export default function PlatformDashboard() {
  const [s, setS] = useState<any>(null);
  useEffect(() => {
    fetch("/api/platform/summary").then((r) => (r.ok ? r.json() : null)).then(setS);
  }, []);
  const cards: [string, string, number | string][] = s
    ? [
        ["🏥", "Pharmacies", s.pharmacies],
        ["🆓", "On free trial", s.subscriptions.trial],
        ["⏳", "Trials ending within 7 days", s.subscriptions.trialEndingIn7Days],
        ["🟢", "Paid (active)", s.subscriptions.active],
        ["🔴", "Expired", s.subscriptions.expired],
        ["⛔", "Suspended", s.subscriptions.suspended],
        ["👥", "Pharmacy users", s.pharmacyUsers],
        ["🛡️", "Super Admins", s.superAdmins],
      ]
    : [];
  return (
    <section>
      <h1>Platform Dashboard</h1>
      <p className="muted">Platform administration only. Super Admins have no access to any pharmacy's medicines, stock, purchases, suppliers, sales or customers.</p>
      <div className="platformCards">
        {cards.map(([icon, label, value]) => (
          <div className="card" key={label}><span>{icon}</span><small>{label}</small><strong>{value}</strong></div>
        ))}
      </div>
      <div className="panel">
        <Link href="/platform/pharmacies">Manage pharmacies →</Link> · <Link href="/platform/plans">Plans →</Link> · <Link href="/platform/super-admins">Super Admins →</Link> · <Link href="/platform/audit">Audit log →</Link>
      </div>
    </section>
  );
}
