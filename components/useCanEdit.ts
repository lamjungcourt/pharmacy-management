"use client";
import { useEffect, useState } from "react";
import { allows, type ModuleKey, type Permissions } from "@/lib/permissions";

/** True when the signed-in user may edit this module. Only hides/shows buttons; the API
 * always checks the permission again. */
export function useCanEdit(module: ModuleKey) {
  const [can, setCan] = useState(false);
  useEffect(() => {
    let live = true;
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((me: { permissions?: Permissions } | null) => live && setCan(!!me && allows(me.permissions ?? {}, module, "edit")))
      .catch(() => live && setCan(false));
    return () => { live = false; };
  }, [module]);
  return can;
}
