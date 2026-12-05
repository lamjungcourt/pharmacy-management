// Demo-data tools — POST /api/seed (load demo medicines/parties/sales) and POST
// /api/reset (clear all shop data) — exist for development, test and training
// installations. A production installation (NODE_ENV=production, which `next start`
// always sets) refuses them for EVERYONE, administrators included. Deliberately not
// configurable: no setting can switch them on in production.
import { NextResponse } from "next/server";

export function demoToolsEnabled(): boolean {
  return process.env.NODE_ENV !== "production";
}

export const DEMO_TOOLS_DISABLED_MESSAGE = "Demo data tools are disabled on this production installation.";

/** The refusal returned by the demo-data endpoints in production (before any other check). */
export function demoToolsDisabledResponse(endpoint: string) {
  console.warn(`[security] refused ${endpoint}: demo data tools are disabled in production`);
  return NextResponse.json({ error: DEMO_TOOLS_DISABLED_MESSAGE }, { status: 403 });
}
