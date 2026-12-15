"use client";
import { useEffect, useState } from "react";

/** True when the signed-in user is a Pharmacy Admin. Only shows/hides buttons: the amendment API
 * refuses every other role (including cashiers with every permission) on its own. */
export function useIsPharmacyAdmin() {
  const [admin, setAdmin] = useState(false);
  useEffect(() => {
    let live = true;
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((me: { role?: string } | null) => live && setAdmin(me?.role === "PHARMACY_ADMIN"))
      .catch(() => live && setAdmin(false));
    return () => { live = false; };
  }, []);
  return admin;
}
