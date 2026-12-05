import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { commitJob, jobJson } from "@/lib/import-export/service";

// Save a previewed import in ONE transaction (all valid rows or nothing).
//   { validRowsOnly: true }    skip rows with errors (otherwise refused while errors exist)
//   { confirmReupload: true }  required when this exact file was already imported
export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenant({ admin: true });
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid import id");
    const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    const job = await commitJob(ctx, id, { validRowsOnly: b.validRowsOnly === true, confirmReupload: b.confirmReupload === true, request: req });
    return NextResponse.json(jobJson(job, true));
  } catch (e) {
    return apiError(e);
  }
}
