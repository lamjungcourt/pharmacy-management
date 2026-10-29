"use client";
import { useEffect, useState } from "react";
import Link from "next/link";
import { nepalDateTime } from "@/lib/nepal-time";

const EVENT_LABEL: Record<string, string> = {
  TRIAL_STARTED: "Free trial started",
  TRIAL_EXTENDED: "Trial extended",
  SUSPENDED: "Pharmacy suspended",
  REACTIVATED: "Pharmacy reactivated",
};
const BASIS_LABEL: Record<string, string> = {
  EXTENDED_RUNNING_TRIAL: "added to the running trial",
  RESTARTED_AFTER_EXPIRY: "counted from the extension time (trial had ended)",
};

export default function SubscriptionPage() {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    fetch("/api/subscription")
      .then(async (r) => ((r.ok ? setD(await r.json()) : setErr((await r.json().catch(() => ({}))).error ?? "Could not load the subscription"))))
      .catch(() => setErr("Could not load the subscription"));
  }, []);
  if (err) return <section><h1>Subscription</h1><p className="notice error">{err}</p></section>;
  if (!d) return <section><h1>Subscription</h1><p>Loading…</p></section>;
  const s = d.subscription;
  const admin = d.role === "PHARMACY_ADMIN";
  const running = s.status === "TRIAL" || s.status === "ACTIVE";
  return (
    <section>
      <h1>Subscription</h1>
      <div className="panel">
        <div className="subGrid">
          <div><small>Status</small><b><span className={`statusPill ${s.status}`} data-testid="sub-status">{s.status}</span></b></div>
          {running && <div><small>Days left</small><b data-testid="sub-days">{s.daysLeft}</b></div>}
          {running && <div><small>{s.status === "TRIAL" ? "Trial ends" : "Paid until"}</small><b>{nepalDateTime(s.endsAt)}</b></div>}
          <div><small>Free trial started</small><b>{nepalDateTime(s.trialStartsAt)}</b></div>
          <div><small>Original trial end (14 days)</small><b>{nepalDateTime(s.originalTrialEndsAt)}</b></div>
          {s.trialEndsAt !== s.originalTrialEndsAt && <div><small>Current trial end (after extensions)</small><b>{nepalDateTime(s.trialEndsAt)}</b></div>}
        </div>
        {s.status === "EXPIRED" && (
          <p className="notice warn">The subscription has expired. All records are kept and can still be viewed and printed, but sales, purchases, payments, stock changes and other changes are blocked until it is renewed.</p>
        )}
        {s.status === "SUSPENDED" && (
          <p className="notice warn">This pharmacy has been suspended by the platform administrator. No data has been deleted. Please contact support.</p>
        )}
        {!admin && !running && <p className="notice warn">Please contact your Pharmacy Admin about the subscription.</p>}
        {d.enforcement && !d.enforcement.enabled && d.enforcement.reason === "TEST_MODE" && (
          <p className="notice error">Subscription enforcement disabled (test mode).</p>
        )}
        {admin && (
          <p className="muted">
            Online payment and renewal requests are not available yet. To renew or extend, please <Link href="/support">contact support</Link>.
          </p>
        )}
      </div>

      {admin && d.plans && (
        <div className="panel">
          <h2>Plans</h2>
          <table>
            <thead><tr><th>Plan</th><th>Duration</th><th>Price (NPR)</th><th>Notes</th></tr></thead>
            <tbody>
              {d.plans.map((p: any) => (
                <tr key={p.id}>
                  <td>{p.name}</td>
                  <td>{p.months} month{p.months === 1 ? "" : "s"}</td>
                  <td>{p.price == null ? "Not set yet" : Number(p.price).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</td>
                  <td>{p.description ?? ""}</td>
                </tr>
              ))}
              {d.plans.length === 0 && <tr><td colSpan={4}>No plans available.</td></tr>}
            </tbody>
          </table>
        </div>
      )}

      {admin && d.history && (
        <div className="panel">
          <h2>History</h2>
          <table className="auditTable">
            <thead><tr><th>When</th><th>Event</th><th>Details</th><th>By</th></tr></thead>
            <tbody>
              {d.history.events.map((e: any) => (
                <tr key={e.id}>
                  <td>{nepalDateTime(e.createdAt)}</td>
                  <td>{EVENT_LABEL[e.type] ?? e.type}</td>
                  <td>
                    {e.type === "TRIAL_STARTED" && <>14-day trial, ends {nepalDateTime(e.newTrialEndsAt)}{e.source === "migration" ? " (started when this system was upgraded)" : ""}</>}
                    {e.type === "TRIAL_EXTENDED" && (
                      <>+{e.days} day{e.days === 1 ? "" : "s"} ({BASIS_LABEL[e.basis] ?? e.basis}): {nepalDateTime(e.previousTrialEndsAt)} → {nepalDateTime(e.newTrialEndsAt)}. Reason: {e.reason}</>
                    )}
                    {(e.type === "SUSPENDED" || e.type === "REACTIVATED") && <>Reason: {e.reason}</>}
                  </td>
                  <td>{e.source === "migration" ? "System upgrade" : e.source === "recovery-cli" ? "Server recovery tool" : "Platform administrator"}</td>
                </tr>
              ))}
              {d.history.periods.map((p: any) => (
                <tr key={`p${p.id}`}>
                  <td>{nepalDateTime(p.createdAt)}</td>
                  <td>Paid period</td>
                  <td>{p.planName}: {nepalDateTime(p.startsAt)} → {nepalDateTime(p.endsAt)}</td>
                  <td>Platform administrator</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
