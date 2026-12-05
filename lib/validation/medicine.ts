import { z } from "zod";
import { optionalText } from "./common";

const count = (field: string) =>
  z.union([z.coerce.number().int(`${field} must be a whole number`).min(0, `${field} cannot be negative`), z.literal("")]).transform((v) => (v === "" ? 0 : v));

/** Medicine master data. SKU is optional: a MED-00001 code is generated when blank. */
export const medicineMasterInput = z
  .object({
    name: z.string({ required_error: "Medicine name is required" }).trim().min(1, "Medicine name is required").max(200),
    genericName: optionalText(200),
    manufacturer: optionalText(200),
    category: optionalText(100),
    dosageForm: optionalText(100),
    strength: optionalText(100),
    unit: optionalText(50).transform((v) => v ?? "unit"),
    sku: optionalText(100),
    barcode: optionalText(100),
    minStock: count("minStock").default(0),
    reorderLevel: z.union([count("reorderLevel"), z.undefined()]),
    // RC3.1 VAT classification: true = VAT exempt, false = VAT applicable, null / not sent =
    // not classified yet (never defaulted to one or the other).
    vatExempt: z.union([z.boolean(), z.null()], { invalid_type_error: "vatExempt must be true, false or null" }).optional().transform((v) => v ?? null),
  })
  .transform((m) => ({ ...m, reorderLevel: m.reorderLevel ?? m.minStock }));
