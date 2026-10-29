import { requireTenant } from "@/lib/tenant";
import { apiError } from "@/lib/api-error";
import { parseDataset } from "@/lib/import-export/service";
import { DATASET_LABEL, TEMPLATE_FILE } from "@/lib/import-export/datasets";
import { templateTable } from "@/lib/import-export/exports";
import { fileResponse, parseFormat } from "@/lib/import-export/http";

// Empty import template with the exact headings (Excel version has a Help sheet).
export async function GET(req: Request, { params }: { params: Promise<{ dataset: string }> }) {
  try {
    await requireTenant({ admin: true, access: "read" });
    const dataset = parseDataset((await params).dataset);
    const format = parseFormat(new URL(req.url).searchParams.get("format"));
    const t = templateTable(dataset);
    return fileResponse(format, `template-${TEMPLATE_FILE[dataset]}`, { name: DATASET_LABEL[dataset], headers: t.headers, rows: [] }, [
      { name: "Help", headers: ["Column", "Required", "Meaning"], rows: t.help, widths: [26, 14, 110] },
    ]);
  } catch (e) {
    return apiError(e);
  }
}
