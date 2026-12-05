# Changelog

## 1.3.1-rc3 — 2026-12-05 (development release, not deployed)

VAT invoice review. Details: `docs/RELEASE-NOTES-RC3.md` (top section).

### Added
- Three-way medicine VAT classification (applicable / exempt / not classified); no silent defaults.
- Pharmacy rule for unclassified medicines on VAT bills (default: refuse until classified), audited.
- Medicines list VAT column, filter and admin bulk classification (`POST /api/medicines/vat-classification`).
- Itemised printed bill with per-line discount, VAT class, taxable, VAT and a VAT summary (`lib/invoice-view.ts`).
- VAT per returned medicine (`ReturnItem.vatAmount`); bill-by-bill VAT register in the VAT summary.
- `tests/rc3-1-vat-invoice.test.ts` (19 tests).

### Changed
- VAT-applicable medicines on a bill without VAT are "sold without VAT", no longer counted as exempt.
- Sales report totals summed in paisa.
- Purchase lines: no default VAT % for unclassified medicines.

### Fixed
- Medicine form could stay on "Saving…" after a validation message (found by the browser check).

### Database
- Migration `20261205200000_rc3_1_vat_classification`.

## 1.3.0-rc3 — 2026-12-05 (development release, not deployed)

Based on RC2 (`a7bf8c1`, 27 Oct 2026). **Not recovered December 4 code** — a new
implementation of the requested improvements. Full notes: `docs/RELEASE-NOTES-RC3.md`.

### Added
- VAT engine in paisa (`lib/vat.ts`): discount before VAT, one rounding per bill,
  VAT-exempt medicines, VAT-exclusive / VAT-inclusive pricing setting.
- VAT snapshot on every sale (rate, method, taxable, exempt; per-line discount share and VAT)
  and VAT on every return.
- VAT % on purchase lines, charged after line and invoice discounts.
- VAT Summary report with reconciliation (`GET /api/reports/vat`, Reports page).
- VAT breakdown on the printed invoice.
- Purchase drafts: Save / Edit / Resume / Delete / Preview / Finalize, autosave, local backup,
  version check, exactly-once finalize (`/api/purchases/drafts…`, `/api/purchases/preview`).
- Sales invoice editing with permanent revisions (`PUT /api/sales/[id]`, `SaleRevision`).
- Purchase edit window on the purchase detail page.
- Landed cost (extra charges), average cost of stock on hand, margin / markup.
- MRP ceiling setting (on by default), batch price correction (`PATCH /api/medicines/[id]/batches/[batchId]`).
- Development sample data (`npm run db:seed-sample`), `npm run setup:dev`, `npm run check`.
- ESLint (`npm run lint`), `.env.test` support for `npm test`, Windows 11 setup guide.

### Changed
- Footer copyright: **B. Link Technology Pvt. Ltd.** (footer only; support details unchanged).
- Purchase edits are audited (before / after, reason).
- VAT rate setting validated; VAT / MRP / expired-sale setting changes audited.
- Landed cost hidden from cashiers like buy price.

### Unchanged (verified by the RC2 test suite)
- Returns, void, FIFO customer payments, overpayment rejection, legacy payment history,
  tenant isolation, permissions, subscription enforcement, import / export.

### Database
- Migration `20261205000000_rc3_vat_drafts_editing_costing` (additive only).

## 1.0.0-rc2 — 2026-10-27
- Consolidated release: returns, void, customer payments, MRP, security (see
  `docs/RELEASE-NOTES-CONSOLIDATED.txt`).
