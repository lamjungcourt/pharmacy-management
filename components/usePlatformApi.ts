"use client";
import { useState } from "react";

/** Small helper for platform pages: JSON requests with a shared message line. */
export function usePlatformApi() {
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  async function send(url: string, method = "GET", body?: unknown) {
    const r = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      setMsg({ ok: false, text: j.error ?? "Something went wrong" });
      return null;
    }
    return j;
  }
  return { msg, setMsg, send };
}
