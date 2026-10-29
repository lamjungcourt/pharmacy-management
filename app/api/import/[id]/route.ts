import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { jobJson } from "@/lib/import-export/service";

// One import with its row-by-row preview / result (own pharmacy only).
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const ctx = await requireTenant({ admin: true, access: "read" });
    const id = Number((await params).id);
    if (!Number.isInteger(id) || id <= 0) throw httpError(400, "Invalid import id");
    const job = await ctx.db.importJob.findUnique({ where: { id } });
    if (!job) throw httpError(404, "Import not found");
    return NextResponse.json(jobJson(job, true));
  } catch (e) {
    return apiError(e);
  }
}
