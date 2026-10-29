import { requireTenant } from "@/lib/tenant";
import { apiError, httpError } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import { canSeeCost } from "@/lib/authz";
import { allows } from "@/lib/permissions";
import { parseDateRange } from "@/lib/supplier-ledger";
import { buildExport, EXPORTS, EXPORT_DATASETS, type ExportDataset } from "@/lib/import-export/exports";
import { fileResponse, parseFormat, stamp } from "@/lib/import-export/http";

// Export one dataset of the signed-in pharmacy as .xlsx (default) or .csv.
//   ?format=csv|xlsx  ?from=YYYY-MM-DD&to=YYYY-MM-DD (dated datasets)
// Needs the "Export" permission AND view permission for that data; cost columns only
// for users allowed to see cost. Reading only — allowed while the subscription is expired.
export async function GET(req: Request, { params }: { params: Promise<{ dataset: string }> }) {
  try {
    // Guard first (session, pharmacy, subscription, Export permission), then the dataset.
    const ctx = await requireTenant({ perm: ["export", "view"] });
    const name = (await params).dataset as ExportDataset;
    if (!EXPORT_DATASETS.includes(name)) throw httpError(404, "Unknown export");
    const def = EXPORTS[name];
    if (!allows(ctx.permissions, def.module, "view")) throw httpError(403, "You do not have permission to view this data");
    const sp = new URL(req.url).searchParams;
    const format = parseFormat(sp.get("format"));
    const range = def.dated ? parseDateRange(sp.get("from"), sp.get("to")) : { from: null, to: null };
    if (range.from && range.to && range.from > range.to) throw httpError(400, "from must be before to");
    const table = await buildExport(ctx.db, name, { cost: canSeeCost(ctx), range });
    const pharmacy = await ctx.db.pharmacy.findUniqueOrThrow({ where: { id: ctx.pharmacyId }, select: { code: true } });
    await audit(ctx.db, {
      pharmacyId: ctx.pharmacyId, actor: ctx, category: "BUSINESS", action: "EXPORT", entity: "Export", entityId: name,
      metadata: { dataset: name, format, rows: table.rows.length, from: sp.get("from"), to: sp.get("to") }, request: req,
    });
    return fileResponse(format, `${pharmacy.code}-${name}-${stamp()}`, { name: def.label, headers: table.headers, rows: table.rows });
  } catch (e) {
    return apiError(e);
  }
}
