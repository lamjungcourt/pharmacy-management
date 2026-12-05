# Pharmacy Management System — RC3 development release (1.3.1-rc3)

## What changed in 1.3.1-rc3 (VAT invoice review, 5 Dec 2026)

Review findings in 1.3.0-rc3 and their fixes:

| Finding in 1.3.0-rc3 | Fix in 1.3.1-rc3 |
|---|---|
| The RC3 migration and the new-medicine form silently made every medicine "VAT applicable". | VAT classification is three-way: **VAT applicable / VAT exempt / Not classified**. Migration `20261205200000_rc3_1_vat_classification` resets RC3's default "applicable" to **Not classified**; medicines marked exempt, or classified by an admin in RC3 (audit log), keep their class. New medicines need an explicit choice (incl. "classify later"). |
| No overview of classification. | Medicines list: **VAT column, VAT filter** (incl. "Not classified"), admin **bulk classification** with a required reason (audited per medicine). Medicine page: clear three-way selector (admin, reason, audited). Pharmacy Profile shows how many medicines are unclassified. |
| An unclassified medicine would have been taxed without anyone deciding. | Pharmacy Profile → **"Medicines without a VAT classification"**: *Refuse to sell them on a VAT bill until classified* (default) / *Charge VAT* / *Charge no VAT* — an explicit, audited admin decision. Bills without VAT are never blocked. Billing shows each item's VAT class and warns before checkout. |
| Printed bill: no per-line discount, VAT class or taxable amount; an exempt-only bill printed only "VAT: not applied". | **Itemised VAT bill**: medicine (batch / expiry), qty, unit price, discount, VAT class, taxable, VAT (blank for exempt medicines), amount; **VAT summary**: subtotal, discount, taxable amount, VAT @ rate, VAT-exempt amount, total VAT, grand total payable, paid, change. Built only from the saved bill; an on-screen warning appears if the lines ever do not add up. Pre-RC3 bills print as before. |
| On a bill with VAT switched off, VAT-applicable medicines were counted as "exempt". | Reported and printed as **"sold without VAT"**, separate from VAT-exempt. |
| A return stored only its total VAT. | **VAT per returned medicine** stored (`ReturnItem.vatAmount`) and checked by the reconciliation. |
| VAT summary could not be traced to individual bills. | **Bill-by-bill VAT register** (incl. returns) on Reports, adding up exactly to the summary. Reconciliation rebuilds taxable / exempt values from the invoice lines independently. |
| Sales report totals summed as floating point. | Summed in exact paisa — equals the sum of the invoices. |

Purchase drafts, invoice editing, costing, footer branding and Support information are unchanged.

**Tests:** 434 passed, 0 failed (RC3 1.3.0: 415). New: `tests/rc3-1-vat-invoice.test.ts` — the 9 requested
scenarios with hand-checked figures (only applicable, only exempt, mixed, discount, VAT-inclusive,
VAT-exclusive, partial return, full return, printed breakdown) plus classification rules, bulk
classification, reconciliation (bills = VAT register = sales report) and the migration itself.

**Before Monday:** after installing / upgrading, open *Medicines → VAT: Not classified* and classify the
medicines (bulk action), or choose a rule in Pharmacy Profile. Until then, unclassified medicines cannot
be sold on a VAT bill (they can on a bill without VAT).

---

# Earlier: 1.3.0-rc3

**Status: development / testing release. Not deployed. Not for the live pharmacy database.**

* Based on: **RC2 (`PHARMACY-RELEASE-RC2-a7bf8c1.zip`, 27 Oct 2026)**, unchanged copy kept.
* **This is NOT recovered December 4 code.** The December 4 working folder and
  conversation were not available. RC3 is a new implementation of the requested
  improvements on top of RC2.
* Database: one new, additive migration `20261205000000_rc3_vat_drafts_editing_costing`.
  No existing value is changed; every sale, return and purchase recorded before RC3
  keeps exactly its stored amounts.

---

## 1. VAT and billing

**Problems found in RC2 and fixed**

| RC2 behaviour | RC3 |
|---|---|
| Sale VAT was worked out from a floating-point net (`(subtotal − discount) × rate`), and the bill subtotal was a running float sum (e.g. `3 × 0.1 = 0.30000000000000004`). | Everything in integer paisa; line amounts exact; **one VAT rounding per bill**. |
| Every item on a bill carried VAT — no way to sell a VAT-exempt medicine on a VAT bill. | Medicines can be marked **VAT-exempt** (Medicines page / medicine detail; admin only, audited). Exempt lines carry no VAT. |
| Only "VAT added on top" pricing. | Pharmacy setting: **VAT-exclusive** (default, as before) or **VAT-inclusive** prices. |
| A return refunded `value × bill total / subtotal`, spreading the bill VAT over exempt lines too. | Returns of RC3 bills refund each line's **own** net value and **own** VAT; a line returned in several steps adds up exactly. The VAT of each return is stored. Pre-RC3 bills keep the RC2 rule. |
| The bill did not remember the VAT rate; reprints / reports depended on stored totals only. | Each bill stores its **VAT snapshot**: rate, method, taxable value, exempt value, and per line its discount share and VAT. Changing the VAT settings never alters an old bill. |
| Purchase VAT was a hand-typed amount per line, **not reduced by the invoice discount**. | Purchase lines take a **VAT %**; VAT is calculated on the value **after** line and invoice discounts. Typed VAT amounts still work (older data, imports). |
| VAT rate in settings accepted any text (a typo became `NaN`). | Validated 0–100 with 2 decimals; changes to VAT rate / method / MRP ceiling are audited. |
| Reports only showed "total tax" of sales. | **VAT Summary** (Reports page): taxable / exempt sales, output VAT, less VAT on customer returns; taxable / exempt purchases, input VAT, less purchase returns; VAT payable; **reconciliation check** proving every RC3 bill adds up (line VAT = bill VAT, lines = subtotal, totals match). |

**Printed invoice**: for RC3 bills a VAT column (exempt lines marked `*`), taxable amount,
VAT-exempt amount, "VAT @ x%" and, for VAT-inclusive pricing, "Prices include VAT".
Pre-RC3 bills print exactly as before. Edited bills show "Revised: n time(s)".

**Billing screen**: shows taxable / exempt values and VAT exactly as the server will
calculate them (same code), flags items above MRP.

## 2. Purchase drafts and editing

**Purchases page buttons**: **＋ New Purchase · 💾 Save Draft · Resume / Edit (drafts list) ·
Delete (drafts list) · 👁️ Preview Invoice · ✅ Finalize Purchase**.

* Drafts are saved **in the database** — they survive closing the browser, a power cut or
  restarting the laptop. Autosave every 30 seconds while there are unsaved changes, plus a
  local copy in the browser for a crash before the first save ("Restore it" banner).
* A draft **never** changes stock, batches or supplier balances. Only **Finalize** does,
  using exactly the same rules as before (supplier ledger, FIFO allocation, advance).
* **No duplicate finalization**: the draft row is locked; a second click, a retry or two
  computers at once return the purchase already recorded (tested with two simultaneous
  requests). Duplicate supplier invoice numbers are still refused.
* **Version check**: an older copy of a draft cannot overwrite a newer save.
* **Delete**: soft delete (kept for the audit log), by the person who started the draft or
  a Pharmacy Admin, optional reason.
* **Preview**: the server's own figures (discount shares, VAT, landed cost, margin, totals)
  and warnings (duplicate invoice, above MRP, archived supplier) — nothing saved.
* Audit: draft created, deleted, finalized.

**Editing recorded purchases** (purchase detail → ✏️ Edit purchase, Pharmacy Admin):
invoice no., notes, credit due date, and — while nothing has been returned or paid later
against the purchase and its stock has not been sold — the lines. Every edit is now
**audited with before / after figures and the reason** (RC2 did not audit purchase edits).

## 3. Sales invoice editing (new)

Sales History → **Edit** (Pharmacy Admin, reason required):

* change quantities, remove lines, add lines, change the discount and amount paid;
* the invoice keeps its number and date; the bill as it was is stored permanently
  (`SaleRevision`, append-only) and the edit is audited;
* stock: old lines put back, new lines taken out (both visible in the stock ledger);
* lines already on the bill keep the price and VAT status they were sold at; new lines use
  the current price (MRP ceiling applies); VAT uses the bill's **own** stored rate;
* customer balance changes by exactly the change in the unpaid part; a lower total on a
  paid bill is recorded as refunded; a walk-in bill must stay fully paid;
* refused for voided bills, bills with returns, bills that customer payments were applied
  to (same rule as void), and bills recorded before RC3 (void and re-bill instead).

## 4. Pricing and costing

* **Landed cost per unit** on every purchase line and batch: net buy value excluding VAT,
  after discounts, plus the line's share of **extra charges** (freight etc. — a new field
  on the purchase that is **not** added to the supplier's bill), spread over paid + free
  units.
* **Average cost** of a medicine = weighted average landed cost of the stock on hand
  (medicine detail). Calculated on demand, so edits / voids never leave a stale average.
* **Margin % and markup %** shown on purchase lines, in the preview and per batch.
* **MRP ceiling** (setting, **on by default**): a selling price above the MRP is refused at
  purchase entry and at billing. Admins correct a batch price on the medicine page
  (**Edit price**, reason required, audited) — only future sales use the new price.
* Landed cost is a cost figure: it is never sent to a Cashier (same rule as buy price).

## 5. M4.5 decisions preserved (all RC2 tests still pass)

Cash-sale returns record cash refunds; credit-sale returns reduce what the invoice owes;
customer payments allocate FIFO; overpayments rejected; return discount / VAT rule
(RC2 rule for older bills, per-line rule for RC3 bills); audited void reversal; legacy
payment history untouched; tenant isolation, RBAC and audit trail unchanged.

## 6. Footer branding

The footer copyright line now reads **"© 2026 B. Link Technology Pvt. Ltd. All rights
reserved."** (desktop and mobile, also on the login page). Support numbers, WhatsApp / Viber
links, the Support page and its company name are **unchanged**. No other branding, invoice
layout or product name was changed. Configurable with `NEXT_PUBLIC_FOOTER_COMPANY`
(build time).

## 7. Development and testing

* Windows 11 guide: `docs/WINDOWS-11-SETUP.md`. One-step setup: `npm run setup:dev`.
* Safe sample data: `npm run db:seed-sample` (refuses production, non-dev databases and
  pharmacies that already have records).
* `npm test` reads the disposable test database from `.env.test` on every OS.
* ESLint added (`npm run lint`: 0 errors). `npm run check` runs lint, types, Prisma
  validation, tests and the production build.

## 8. Verification done for this release

| Check | Result |
|---|---|
| Automated tests | see "Test results" in the release summary (all RC2 tests + new RC3 tests) |
| TypeScript (`tsc --noEmit`) | pass |
| ESLint | 0 errors (style warnings only, mostly in RC2 code) |
| Prisma schema validation | pass |
| Migrations vs schema drift | none (database built from migrations = database built from schema: columns, types, nullability, defaults, indexes) |
| Production build (`next build`) | pass |
| Browser check (Chrome, desktop + mobile width) | 30/30: login, settings, drafts save / reload / resume / preview / finalize / delete, billing VAT with exempt item, invoice VAT breakdown, invoice edit, VAT summary reconciled, medicine VAT status / average cost, purchase edit window, footer desktop + mobile + login page |

## 9. Known limitations / not done — please read before Monday

1. **Not December 4 code.** Anything decided on December 4 that is not listed above is not
   in RC3. Please list any such decisions so they can be added.
2. **Money columns are still `Float`** in the database (RC2 decision D6). All calculations
   are done in integer paisa and stored rounded to 2 decimals; converting columns to
   `Decimal` is a larger migration left for a later release.
3. **`prisma migrate deploy` was not run in the build environment** (Prisma's native engine
   could not be downloaded there). The migration was applied with `psql` on fresh
   databases and compared against the schema (no drift); please run
   `npm run setup:dev` on the laptop as the first real check.
4. **Windows steps were written, not executed on Windows.** The code avoids
   shell-specific commands; please report any step that fails.
5. **VAT report** is a summary by transaction date. Voided bills are excluded (not reversed
   in the month of cancellation), and it is not an IRD-format sales / purchase register.
6. **Purchase VAT** is always "added on top" (VAT-inclusive purchase prices are not
   supported). Purchase-return VAT is proportional to the returned line value.
7. **Profit figures** in reports still use each sale line's buy-rate snapshot, not landed
   or average cost.
8. **Invoice editing**: customer cannot be changed (void and re-bill); no time limit
   setting; bills recorded before RC3 cannot be edited.
9. **MRP ceiling is on by default** — existing stock priced above its MRP cannot be sold
   until an admin corrects the price (or switches the ceiling off in Pharmacy Profile).
10. New screen texts are English only (Nepali / Hindi show the English text).
11. Pre-existing from RC2: no `favicon.ico` (harmless 404 in the browser console);
    ~155 ESLint style warnings.
