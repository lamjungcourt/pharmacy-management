"use client";
import { useEffect } from "react";

// Shown when the browser still has a login cookie but the session was ended (password
// reset/change, role or permission change, deactivation, account deleted): sign out
// cleanly and go to the login page.
export default function SessionEnded() {
  useEffect(() => {
    fetch("/api/auth/logout", { method: "POST" }).finally(() => window.location.replace("/login?ended=1"));
  }, []);
  return <p style={{ padding: 24 }}>Your session has ended. Please sign in again…</p>;
}
