import { NextResponse } from "next/server";

export type HttpError = Error & { status: number; details?: Record<string, unknown> };

/** Create an error that apiError() turns into a JSON response with this status. */
export function httpError(status: number, message: string, details?: Record<string, unknown>): HttpError {
  const e = new Error(message) as HttpError;
  e.status = status;
  if (details) e.details = details;
  return e;
}

/** Reject state-changing requests that are not JSON (blocks cross-site HTML form posts). */
export function requireJson(req: Request) {
  const ct = req.headers.get("content-type") ?? "";
  if (!ct.toLowerCase().includes("application/json")) {
    throw httpError(415, "Requests must be sent as application/json");
  }
}

/** Parse a JSON body, turning malformed JSON into a 400 instead of a 500. */
export async function readJson<T = any>(req: Request): Promise<T> {
  try {
    return (await req.json()) as T;
  } catch {
    throw httpError(400, "Request body must be valid JSON");
  }
}

export function apiError(e: unknown) {
  const err = e as Error & {
    status?: number;
    code?: string;
    details?: Record<string, unknown>;
    meta?: { target?: string[] | string; field_name?: string };
  };
  if (err.code === "P2002") {
    const target = err.meta?.target;
    const field = Array.isArray(target) ? target.join(", ") : typeof target === "string" ? target : "value";
    return NextResponse.json({ error: `That ${field} is already in use.` }, { status: 409 });
  }
  if (err.code === "P2025") {
    return NextResponse.json({ error: "Record not found." }, { status: 404 });
  }
  if (err.code === "P2003" || err.code === "P2014") {
    return NextResponse.json(
      { error: "This can't be deleted because it's already used in existing sales, purchases, or stock records." },
      { status: 409 }
    );
  }
  // Database tenant guard (triggers in the tenant_contract migration): never reveal
  // anything about another pharmacy — the record simply "does not exist".
  if (/Cross-pharmacy reference rejected|pharmacy of a .* row cannot be changed/.test(err.message ?? "")) {
    console.error("[tenant] blocked by database guard:", err.message);
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  // Database-library errors carry internal details (queries, column names, stack
  // fragments): log them on the server, show the user a plain message.
  const name = (err as { name?: string }).name ?? "";
  if (name.startsWith("PrismaClient") || (typeof err.code === "string" && /^P\d{4}$/.test(err.code))) {
    console.error("[db]", name || err.code, String(err.message ?? "").slice(-400));
    const invalid = name === "PrismaClientValidationError";
    return NextResponse.json(
      { error: invalid ? "Some of the values sent are not valid. Please check the form and try again." : "The request could not be completed. Please try again." },
      { status: invalid ? 400 : 500 }
    );
  }
  const status = err.status ?? 400;
  const message = err.message || "Something went wrong";
  return NextResponse.json(err.details ? { error: message, ...err.details } : { error: message }, { status });
}
