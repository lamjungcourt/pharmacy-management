import { NextResponse } from "next/server";
import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { createPreview, jobJson, parseDataset, parseOptions } from "@/lib/import-export/service";

// Import history (Pharmacy Admin): latest first, without the row details.
export async function GET(req: Request) {
  try {
    const ctx = await requireTenant({ admin: true, access: "read" });
    const take = Math.min(100, Math.max(1, Number(new URL(req.url).searchParams.get("take")) || 30));
    const jobs = await ctx.db.importJob.findMany({ orderBy: { id: "desc" }, take });
    return NextResponse.json(jobs.map((j) => jobJson(j)));
  } catch (e) {
    return apiError(e);
  }
}

// Upload a .xlsx / .csv file -> PREVIEW. Nothing in medicines, stock, purchases,
// suppliers or customers changes until the preview is committed.
export async function POST(req: Request) {
  try {
    const ctx = await requireTenant({ admin: true });
    const ct = req.headers.get("content-type") ?? "";
    if (!ct.toLowerCase().startsWith("multipart/form-data")) throw httpError(415, "Upload the file as multipart/form-data");
    const form = await req.formData().catch(() => {
      throw httpError(400, "Could not read the upload");
    });
    const file = form.get("file");
    if (!file || typeof file === "string") throw httpError(400, "Choose a file to upload");
    const dataset = parseDataset(form.get("dataset"));
    const options = parseOptions({ createMissingSuppliers: form.get("createMissingSuppliers"), updateEmptyFields: form.get("updateEmptyFields") });
    const bytes = Buffer.from(await file.arrayBuffer());
    const job = await createPreview(ctx, { dataset, fileName: file.name, bytes, options, request: req });
    return NextResponse.json(jobJson(job, true), { status: 201 });
  } catch (e) {
    return apiError(e);
  }
}
