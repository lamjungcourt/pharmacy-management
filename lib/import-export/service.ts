// Import jobs: upload -> PREVIEW (nothing changed) -> COMMIT (one transaction) or CANCEL.
// Every step is audited (category BUSINESS). A committed / cancelled / failed job is
// permanent history (database trigger).
import { createHash } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { httpError } from "@/lib/api-error";
import { audit } from "@/lib/audit";
import type { TenantContext } from "@/lib/tenant";
import { parseCsv } from "./csv";
import { readXlsx } from "./xlsx";
import { DATASET_LABEL, IMPORT_DATASETS, mapRows, type ImportDataset, type MappedRow } from "./datasets";
import { analyze, commitPlan, type ImportOptions, type ImportSummary, type PreviewRow } from "./importers";

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
export const MAX_ROWS = 5000;

export function parseDataset(v: unknown): ImportDataset {
  const d = String(v ?? "").toUpperCase();
  if (!IMPORT_DATASETS.includes(d as ImportDataset)) throw httpError(400, `dataset must be one of ${IMPORT_DATASETS.join(", ")}`);
  return d as ImportDataset;
}

export function parseOptions(v: unknown): ImportOptions {
  const o = (v && typeof v === "object" ? v : {}) as Record<string, unknown>;
  const yes = (x: unknown) => x === true || x === "true" || x === "1" || x === "on";
  return { createMissingSuppliers: yes(o.createMissingSuppliers), updateEmptyFields: yes(o.updateEmptyFields) };
}

/** Read an uploaded .csv / .xlsx into a table of strings. */
export async function readTable(fileName: string, bytes: Buffer): Promise<{ table: string[][]; fileType: "csv" | "xlsx" }> {
  if (bytes.length === 0) throw httpError(400, "The file is empty");
  if (bytes.length > MAX_FILE_BYTES) throw httpError(400, `The file is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB`);
  const lower = fileName.toLowerCase();
  const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b; // .xlsx is a zip archive
  if (lower.endsWith(".xlsx")) {
    if (!isZip) throw httpError(400, "This file is named .xlsx but is not an Excel workbook");
    try {
      return { table: await readXlsx(bytes), fileType: "xlsx" };
    } catch (e) {
      throw httpError(400, (e as Error).message);
    }
  }
  if (lower.endsWith(".csv")) {
    if (isZip) throw httpError(400, "This file is named .csv but is an Excel workbook — save it as .xlsx or as CSV");
    let textValue: string;
    try {
      textValue = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw httpError(400, "The CSV file is not UTF-8 text. In Excel use 'Save As' → 'CSV UTF-8'");
    }
    try {
      return { table: parseCsv(textValue), fileType: "csv" };
    } catch (e) {
      throw httpError(400, (e as Error).message);
    }
  }
  throw httpError(400, "Only .xlsx (Excel) and .csv files can be imported");
}

type JobSummary = ImportSummary & {
  dataset: ImportDataset;
  unknownColumns: string[];
  alreadyImported: { jobId: number; at: string; by: string } | null;
};

const jsonRows = (rows: PreviewRow[]) => rows as unknown as Prisma.InputJsonValue;

/** Upload: parse, check, analyze, and store a PREVIEW job. Changes no business data. */
export async function createPreview(
  ctx: TenantContext,
  input: { dataset: ImportDataset; fileName: string; bytes: Buffer; options: ImportOptions; request?: Request }
) {
  const fileName = input.fileName.slice(0, 255) || "upload";
  const { table, fileType } = await readTable(fileName, input.bytes);
  const mapped = mapRows(input.dataset, table);
  if (mapped.duplicateHeadings.length) throw httpError(400, `These columns appear twice: ${mapped.duplicateHeadings.join(", ")}`);
  if (mapped.missingRequired.length) {
    throw httpError(400, `This is not a ${DATASET_LABEL[input.dataset]} file: required column(s) missing: ${mapped.missingRequired.join(", ")}. Download the template to see the exact headings.`);
  }
  if (mapped.rows.length === 0) throw httpError(400, "The file has a heading row but no data rows");
  if (mapped.rows.length > MAX_ROWS) throw httpError(400, `The file has ${mapped.rows.length} rows; the limit is ${MAX_ROWS} per file`);

  const fileHash = createHash("sha256").update(input.bytes).digest("hex");
  const previous = await ctx.db.importJob.findFirst({
    where: { fileHash, dataset: input.dataset, status: "COMMITTED" },
    orderBy: { id: "desc" },
    select: { id: true, committedAt: true, createdByUsername: true },
  });
  const analysis = await analyze(ctx.db as unknown as Prisma.TransactionClient, input.dataset, mapped.rows, input.options);
  const summary: JobSummary = {
    ...analysis.summary,
    dataset: input.dataset,
    unknownColumns: mapped.unknown,
    alreadyImported: previous ? { jobId: previous.id, at: (previous.committedAt ?? new Date()).toISOString(), by: previous.createdByUsername } : null,
  };
  const rows = analysis.rows;
  return ctx.db.$transaction(async (tx) => {
    const job = await tx.importJob.create({
      data: {
        pharmacyId: ctx.pharmacyId, dataset: input.dataset, fileName, fileType, fileHash, status: "PREVIEW",
        options: input.options as Prisma.InputJsonValue, rows: jsonRows(rows), summary: summary as unknown as Prisma.InputJsonValue,
        createdById: ctx.id, createdByUsername: ctx.username,
      },
    });
    await audit(tx, {
      pharmacyId: ctx.pharmacyId, actor: ctx, category: "BUSINESS", action: "IMPORT_PREVIEW", entity: "ImportJob", entityId: job.id,
      metadata: { dataset: input.dataset, fileName, rows: summary.rows, ok: summary.ok, errors: summary.errors, duplicates: summary.duplicates }, request: input.request,
    });
    return job;
  });
}

function rowsOf(job: { rows: Prisma.JsonValue }): MappedRow[] {
  return (job.rows as unknown as PreviewRow[]).map((r) => ({ rowNo: r.rowNo, values: r.values }));
}

/** Commit a PREVIEW job in ONE transaction; on failure nothing is saved and the job is FAILED. */
export async function commitJob(
  ctx: TenantContext,
  jobId: number,
  input: { validRowsOnly: boolean; confirmReupload: boolean; request?: Request }
) {
  const job = await ctx.db.importJob.findUnique({ where: { id: jobId } });
  if (!job) throw httpError(404, "Import not found");
  if (job.status !== "PREVIEW") throw httpError(409, `This import is already ${job.status.toLowerCase()}`);
  const summary = job.summary as unknown as JobSummary;
  if (summary.alreadyImported && !input.confirmReupload) {
    throw httpError(409, `This exact file was already imported (import #${summary.alreadyImported.jobId}). Confirm to import it again.`, { code: "REUPLOAD_CONFIRM" });
  }
  if (summary.errors > 0 && !input.validRowsOnly) {
    throw httpError(400, `The file has ${summary.errors} row(s) with errors. Fix them and upload again, or choose "Import valid rows only".`, { code: "HAS_ERRORS" });
  }
  const dataset = job.dataset as ImportDataset;
  const options = (job.options ?? {}) as ImportOptions;
  const previewRows = job.rows as unknown as PreviewRow[];
  try {
    return await ctx.db.$transaction(
      async (tx) => {
        // One commit per job, even with two clicks at once.
        const locked = await tx.$queryRaw<{ status: string }[]>`SELECT "status"::text AS status FROM "ImportJob" WHERE "id" = ${jobId} AND "pharmacyId" = ${ctx.pharmacyId} FOR UPDATE`;
        if (!locked.length || locked[0].status !== "PREVIEW") throw httpError(409, "This import was already committed or cancelled");
        // The data may have changed since the preview: analyze again inside the transaction.
        const again = await analyze(tx, dataset, rowsOf(job), options);
        const changed = again.rows.filter((r, i) => previewRows[i] && previewRows[i].status === "OK" && r.status !== "OK");
        if (changed.length) {
          throw httpError(409, `Your data changed since the preview (row ${changed[0].rowNo}: ${changed[0].messages[0] ?? changed[0].action}). Upload the file again to get a new preview.`, { code: "STALE_PREVIEW" });
        }
        const result = await commitPlan(tx, { userId: ctx.id, pharmacyId: ctx.pharmacyId, jobId, fileName: job.fileName }, again.plan);
        const done = await tx.importJob.update({
          where: { id: jobId },
          data: { status: "COMMITTED", committedById: ctx.id, committedAt: new Date(), result: result as unknown as Prisma.InputJsonValue },
        });
        await audit(tx, {
          pharmacyId: ctx.pharmacyId, actor: ctx, category: "BUSINESS", action: "IMPORT_COMMITTED", entity: "ImportJob", entityId: jobId,
          metadata: {
            dataset, fileName: job.fileName, importedRows: again.summary.ok, skippedErrors: again.summary.errors, skippedDuplicates: again.summary.duplicates,
            created: { medicines: result.medicinesCreated.length, suppliers: result.suppliersCreated.length, customers: result.customersCreated.length, purchases: result.purchases.length },
            reupload: !!summary.alreadyImported,
          },
          request: input.request,
        });
        return done;
      },
      { timeout: 120_000, maxWait: 10_000 }
    );
  } catch (e) {
    const err = e as Error & { status?: number; details?: { code?: string } };
    // A stale preview, a double commit or a re-upload confirmation is not a failed import.
    const code = err.details?.code;
    if (err.status === 409 && code !== "STALE_PREVIEW") throw e;
    const reason = (err.message || "Unexpected error").slice(0, 500);
    await ctx.db.$transaction(async (tx) => {
      const n = await tx.importJob.updateMany({ where: { id: jobId, status: "PREVIEW" }, data: { status: "FAILED", failureReason: reason } });
      if (n.count) {
        await audit(tx, {
          pharmacyId: ctx.pharmacyId, actor: ctx, category: "BUSINESS", action: "IMPORT_FAILED", entity: "ImportJob", entityId: jobId,
          reason, metadata: { dataset, fileName: job.fileName }, request: input.request,
        });
      }
    });
    if (err.status) throw e;
    throw httpError(500, `The import failed and nothing was saved: ${reason}`);
  }
}

export async function cancelJob(ctx: TenantContext, jobId: number, request?: Request) {
  return ctx.db.$transaction(async (tx) => {
    const n = await tx.importJob.updateMany({ where: { id: jobId, status: "PREVIEW" }, data: { status: "CANCELLED" } });
    if (!n.count) {
      const job = await tx.importJob.findUnique({ where: { id: jobId }, select: { status: true } });
      if (!job) throw httpError(404, "Import not found");
      throw httpError(409, `This import is already ${job.status.toLowerCase()}`);
    }
    await audit(tx, { pharmacyId: ctx.pharmacyId, actor: ctx, category: "BUSINESS", action: "IMPORT_CANCELLED", entity: "ImportJob", entityId: jobId, request });
    return tx.importJob.findUniqueOrThrow({ where: { id: jobId } });
  });
}

/** Job for the API (rows included only for a single job). */
export function jobJson(job: {
  id: number; dataset: string; fileName: string; fileType: string; status: string; options: Prisma.JsonValue; summary: Prisma.JsonValue;
  result: Prisma.JsonValue; failureReason: string | null; createdByUsername: string; createdAt: Date; committedAt: Date | null; rows?: Prisma.JsonValue;
}, withRows = false) {
  return {
    id: job.id, dataset: job.dataset, datasetLabel: DATASET_LABEL[job.dataset as ImportDataset] ?? job.dataset, fileName: job.fileName, fileType: job.fileType,
    status: job.status, options: job.options, summary: job.summary, result: job.result, failureReason: job.failureReason,
    createdBy: job.createdByUsername, createdAt: job.createdAt.toISOString(), committedAt: job.committedAt?.toISOString() ?? null,
    ...(withRows ? { rows: job.rows } : {}),
  };
}
