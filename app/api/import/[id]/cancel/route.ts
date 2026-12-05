import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { cancelJob, jobJson } from "@/lib/import-export/service";

// Discard a preview (nothing was saved; the preview stays in the history as cancelled).
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenant({ admin: true });
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid import id");
    return NextResponse.json(jobJson(await cancelJob(ctx, id, req)));
  } catch (e) {
    return apiError(e);
  }
}
