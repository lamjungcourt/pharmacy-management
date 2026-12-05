# Pharmacy / Medical Shop Management System

A Next.js + TypeScript + PostgreSQL pharmacy management system with login-protected access, POS billing, printable invoices, inventory, purchases, returns, and reporting.

> **Version 1.3.1-rc3 — development release (not deployed).** Based on RC2. Adds correct
> VAT (exempt items, inclusive/exclusive pricing, VAT summary with reconciliation, VAT on the
> itemised printed bill, medicine VAT classification without silent defaults), purchase drafts (Save / Resume / Preview / Finalize), sales invoice
> editing with revisions, landed / average cost and the MRP ceiling.
> See **`docs/RELEASE-NOTES-RC3.md`** (incl. known limitations), **`CHANGELOG.md`** and, for a
> Windows 11 laptop, **`docs/WINDOWS-11-SETUP.md`**.

## Included
- **Authentication**: username/password login, bcrypt-hashed passwords, signed session cookies, route protection via middleware, admin-only sections (Users, Settings), logout.
- **Dashboard** with a Daily/Monthly toggle showing sales, purchases, bills, profit, stock, low-stock/expiry alerts, and total dues (to suppliers and from customers).
- **Billing (POS)**: FEFO batch selection, live cart, discounts, VAT, walk-in or registered customers, automatic stock decrement, sequential invoice numbers, and **credit ("udhaar") sales** — sell now and collect payment later against a customer's account.
- **Printable invoices**: a print-formatted receipt view that opens the browser print dialog — works for A4 printers or thermal receipt printers, no extra dependencies.
- **Medicines & batches**, **Stock overview** with low-stock/expired/expiring filters and manual stock adjustments (with an audit trail via stock transactions).
- **Purchases** (stock-in) with supplier ("Party") selection, **cash-paid-now tracking**, and automatic batch creation/update. Any unpaid balance is tracked as a running due against that supplier.
- **Purchase Returns to Supplier**: return stock from any batch back to its supplier — reduces stock and automatically reduces what you owe that supplier.
- **Suppliers ("Party")** and **Customers** management (CRUD), each with a running due/credit balance and a "Record Payment" action to settle it.
- **Sales history** with search and reprint.
- **Returns** (customer → shop): look up an invoice, return specific line items, stock is restored automatically.
- **Reports**: a Daily/Monthly **Sales Report** and a Daily/Monthly **Purchase Report**, revenue/profit/discount totals, top-selling medicines, low-stock and expiry reports, supplier/customer due summaries, with a custom date range filter.
- **Users & Roles** (admin-only): the Dashboard's main account is Admin, who can create/manage other users (cashiers or additional admins), reset passwords, and change roles.
- PostgreSQL relational schema for users, medicines, batches, suppliers, customers, purchases, purchase returns, sales, customer/supplier payments, returns, and stock transactions.
- Responsive desktop/mobile layout.

## What's new in this update
- `Purchase.paidAmount` + `Supplier.dueAmount` — cash paid at purchase time vs. what's still owed to the supplier ("party").
- `PurchaseReturn` / `PurchaseReturnItem` — a dedicated Purchase Returns page to send stock back to a supplier.
- `Customer.dueAmount` + credit sales in Billing — record a sale even when the customer pays less than the total (udhaar), and collect payment later.
- `SupplierPayment` / `CustomerPayment` — payment history logs backing the "Record Payment" actions on the Suppliers and Customers pages.
- Dashboard and Reports now break sales and purchases down by **Daily** or **Monthly** periods, and surface total dues.
- Fixed a bug in the old dashboard API that could crash the page (it computed profit from `sale.items` without including that relation in the query).

## Run locally

1. Install Node.js 22 LTS (20.12+) and PostgreSQL 15–17. On Windows follow `docs/WINDOWS-11-SETUP.md`.
2. Create a PostgreSQL database named `pharmacy`.
3. Copy `.env.example` to `.env`, set `DATABASE_URL`, and set `SESSION_SECRET` to a long random string (e.g. `openssl rand -base64 32`).
4. Run (new, empty database):
   ```
   npm install
   npx prisma generate
   npm run db:migrate:deploy
   npm run db:seed
   npm run dev
   ```
   The schema is managed with Prisma **migrations** (`prisma/migrations`). Do not use `npm run db:push` any more — it bypasses the migration history. An existing database that was created with `db:push` must be upgraded with the steps in "Upgrading an existing database" below.
5. Open http://localhost:3000 — you'll be redirected to `/login`.
6. Sign in with the seeded accounts — both must choose a new password at first sign-in:
   - Pharmacy Admin: **admin / admin123** (the shop: medicines, sales, purchases, users, subscription page);
   - Super Admin: **superadmin / superadmin123** (the Platform area: pharmacies, trials, plans, resetting admin passwords, suspending / reactivating).

## Production security settings (release candidate 2)

- **Login-attempt protection** is always on. Defaults: 10 failed sign-ins per username, 5 per username from one IP, 20 per IP within 15 minutes lock sign-in for 15 minutes. Settings: `LOGIN_MAX_FAILURES_PER_ACCOUNT`, `LOGIN_MAX_FAILURES_PER_ACCOUNT_IP`, `LOGIN_MAX_FAILURES_PER_IP`, `LOGIN_FAILURE_WINDOW_MINUTES`, `LOGIN_LOCKOUT_MINUTES`. Per-IP limits need `LOGIN_TRUSTED_PROXY_HOPS` (1 behind an AWS Application Load Balancer; 0 = no proxy, X-Forwarded-For is not trusted).
- **Demo data tools** (`/api/seed`, `/api/reset` and the "Clear Demo Data" panel) are refused in production for everyone.
- **First-time setup in production**: `npm run db:seed` requires `ADMIN_INITIAL_PASSWORD` (12+ characters) and `SUPER_ADMIN_USERNAME` / `SUPER_ADMIN_PASSWORD`.
- Fresh installation on AWS: `docs/AWS-FRESH-INSTALL-RUNBOOK.txt`.

## Adding medicines and stock (entered once)

- **Medicines → Add**: fill the medicine details (SKU is generated as `MED-00001` when left blank). An Admin can fill the stock fields on the same form (batch, quantity, free quantity, expiry, buy price, selling price / MRP, discount, VAT) and choose where the stock came from:
  - **New purchase from a vendor** (default): vendor, invoice no., date and payment (paid in full, or credit / part paid with method and reference). The medicine, batch, purchase, stock movement, payment receipt and vendor due/ledger are all recorded together in one transaction — it appears in Purchases, the vendor's ledger, the medicine's purchase history, Stock, Billing and Reports without entering anything again. Supplier advance and FIFO apply exactly as on the Purchases page.
  - **Opening stock already in the shop**: adds the batch and stock only (no purchase, nothing owed).
- **Purchases**: choosing a medicine fills its last buy price and MRP; choosing one of its existing batches also fills the expiry date. A new medicine can be added straight from a purchase line (**+ New medicine…**).
- A medicine with the same name, strength and manufacturer cannot be created twice — add new stock for it from Purchases.

## Supplier payments, dues and ledger

- **Balance** per supplier = opening balance + purchases − payments − purchase returns. Positive = owed to the supplier; negative = **supplier advance** (paid more than owed).
- Payments (Suppliers page → **Pay**, or supplier detail → **Record payment**) record amount, date, method, reference, notes and who recorded them. They always settle the oldest dues first, automatically (strict FIFO: opening balance, then oldest purchase); a specific purchase cannot be chosen. A purchase return first reduces the purchase it came from. Any excess is kept as supplier advance and is **applied automatically to that supplier's next purchases**.
- Mistakes are corrected by **voiding** (with a reason) — payments and purchases are never deleted. A voided purchase's paid amount is re-applied to the supplier's other dues or becomes supplier advance.
- Purchase returns are recorded against the purchase they came from and credited at the net price paid (after discount, including VAT).
- Supplier detail → **Ledger** shows every transaction with a running balance, with print and CSV export.
- `npm run db:reconcile-suppliers` checks that every cached balance matches the records (`-- --fix` recomputes derived data only). Also available to admins at `GET /api/admin/reconcile/suppliers`.

## Upgrading an existing database (supplier ledger release)

Do these in order; stop and investigate if any step reports a problem.

1. **Back up** and verify the backup restores:
   `pg_dump -Fc "$DATABASE_URL" > before-supplier-ledger.dump` then `pg_restore --list before-supplier-ledger.dump > /dev/null`
   (ideally restore it into a scratch database and open it).
2. **Baseline** — check the live database matches migration `0_init` (it was created with `db:push`), then mark it as applied. Compare against a folder that holds **only** `0_init` (the full folder also contains the new supplier-ledger migrations, which the live database does not have yet):
   ```
   mkdir -p /tmp/m0 && cp -r prisma/migrations/0_init prisma/migrations/migration_lock.toml /tmp/m0/
   npx prisma migrate diff --from-url "$DATABASE_URL" --to-migrations /tmp/m0 --shadow-database-url "$SHADOW_DATABASE_URL" --script
   # expected output: "-- This is an empty migration." Anything else = the live schema differs; stop and investigate.
   npx prisma migrate resolve --applied 0_init
   ```
3. Apply **only** the additive supplier-ledger migration (old app builds keep working on it). `migrate deploy` would also apply the constraints migration, so run this one file explicitly and record it:
   ```
   npx prisma db execute --file prisma/migrations/20261007000000_supplier_ledger/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261007000000_supplier_ledger
   ```
4. **Backfill dry-run** (writes nothing): `npm run db:backfill-supplier-ledger`. Review the JSON/CSV report in `./backfill-reports` — every supplier whose balance changes is listed with the reason.
5. **Apply** the backfill (maintenance window, together with deploying this build): `npm run db:backfill-supplier-ledger -- --apply`, then `npm run db:reconcile-suppliers` (must report CLEAN).
6. Once the report shows no blocking issues (duplicate invoice numbers, non-positive payments, negative opening balances), apply the constraints migration **on its own** (a plain `migrate deploy` would now also apply the pharmacy-separation migrations below):
   ```
   npx prisma db execute --file prisma/migrations/20261007000100_supplier_constraints/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261007000100_supplier_constraints
   ```

Rollback: redeploy the previous build — the new columns/tables are additive and ignored by it, and `Supplier.dueAmount` holds a correct balance. The pre-upgrade balances are kept in `Supplier.legacyDueAmount`. Full restore from the step-1 backup is the last resort.

## Pharmacy separation (multi-pharmacy foundation, M1)

Every business record (medicines, batches, suppliers, purchases, supplier payments and allocations, returns, customers, sales, stock movements, users) now belongs to a **pharmacy**. The existing shop becomes **Pharmacy #1 (`PH-0001`)**, with its profile copied from the old shop settings.
- Every API resolves the pharmacy from the signed-in user's database record (`requireTenant()` in `lib/tenant.ts`) and uses a database client limited to that pharmacy. Another pharmacy's records simply do not exist for the caller (404).
- The database itself rejects any row that points at another pharmacy's row, and any change of a row's pharmacy (triggers in `20261008000200_tenant_contract`).
- SKU, barcode, sale invoice numbers (INV), supplier receipt numbers (SPR) and purchase-return numbers (PRN) are unique **per pharmacy**, and each pharmacy has its own number series (`DocumentSequence`). Existing numbers are unchanged and new ones continue after them. Numbers are never reused, and a reset no longer restarts them.
- The pharmacy profile (Settings page) is per pharmacy. `ShopSettings` is no longer used but is kept, so the upgrade stays reversible.
- `npm run db:cleanup-demo` and `npm run db:reset-to-admin-only` now require `-- --pharmacy <id>` and only touch that pharmacy. `POST /api/seed` and the in-app reset only affect the caller's own pharmacy.

### Upgrading an existing database to pharmacy separation
After the supplier-ledger upgrade above (reconciliation CLEAN), in a maintenance window. **Test on a restored copy first.**
1. Fresh backup, and check it restores (`pg_dump -Fc …`, `pg_restore --list …`).
2. Integrity snapshot **before** (read-only): `npm run platform:verify-integrity -- --save before-m1.json`
3. Apply the three steps in order (each one is a single transaction):
   ```
   npx prisma db execute --file prisma/migrations/20261008000000_tenant_expand/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261008000000_tenant_expand
   npx prisma db execute --file prisma/migrations/20261008000100_tenant_backfill/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261008000100_tenant_backfill
   npx prisma db execute --file prisma/migrations/20261008000200_tenant_contract/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261008000200_tenant_contract
   ```
4. Compare **after**: `npm run platform:verify-integrity -- --compare before-m1.json` must print `RESULT: IDENTICAL` (supplier balances, advances, allocations, purchase totals, stock, document numbers, row counts, money totals). Any difference: stop and restore the backup.
5. `npm run db:reconcile-suppliers` must report `RESULT: CLEAN`. Then deploy this build.

A database that was created with `prisma db push` (no migration history) must first be baselined, or recreated from the migrations if it only holds test data.

## Roles, Super Admin, permissions and audit log (M2)

**Roles**
- **Super Admin** — platform level, belongs to no pharmacy (the database enforces this). Uses only the **Platform** area: create, edit, suspend and reactivate pharmacies; create each pharmacy's first admin; reset passwords, force password changes and deactivate pharmacy accounts; create other Super Admins; read the platform audit log. A Super Admin **cannot open any pharmacy's business data** (medicines, stock, sales, purchases, suppliers, customers, reports): those pages send them back to the Platform area and those APIs answer 403. There is no support-view or impersonation.
- **Pharmacy Admin** (was "Admin") — everything inside **their own** pharmacy, including Users & Permissions, Pharmacy Profile and the pharmacy's Audit Log. Can create Pharmacy Admins and Cashiers for their own pharmacy only; can never create a Super Admin or touch another pharmacy.
- **Cashier** — only what the Pharmacy Admin ticks on the Users page. The standard cashier set: Dashboard, Billing, Sales history / reprint, Customer returns, Customers, Medicines view/add, Stock **view**. **Stock adjustment is off by default** and can be granted per cashier; an adjustment always needs a reason, is saved in one transaction with its stock-history row and audit entry, and can never make stock negative. Users, Pharmacy Profile, Audit Log, voids, reconciliation, reset and demo data can never be given to a cashier.

**Passwords and sessions**
- New accounts and reset passwords get a temporary password; the user must choose their own (at least 8 characters) before anything else works.
- A password reset, forced change, role change, permission change or deactivation ends that user's open sessions **immediately** (every request re-checks the account in the database).
- Protections: you cannot reset, deactivate, demote or delete your own account; the pharmacy's protected main admin cannot be demoted, deactivated or deleted by other admins; the last active Super Admin cannot be deactivated; Super Admins cannot be deleted. A suspended pharmacy's users cannot sign in (no data is deleted).

**Creating the first Super Admin / recovering access** (run on the server):
```
# set SUPER_ADMIN_USERNAME and SUPER_ADMIN_PASSWORD (12+ characters in production) in .env, then:
npm run platform:create-superadmin
# lost the password? reset it (signs out all sessions, forces a new password):
npm run platform:create-superadmin -- --reset
```

**Audit log** — sign-ins (and failed sign-ins), sign-outs, password changes/resets, user and permission changes, pharmacy create/edit/suspend/reactivate, Super Admin creation and stock adjustments. Each entry is written in the same transaction as the action (a cancelled action leaves no entry) and the database refuses any edit or delete of audit entries. Pharmacy Admins see their own pharmacy's entries; Super Admins see platform and security entries, never business details.

### Upgrading an existing database to M2
After the M1 upgrade above, in a maintenance window. **Test on a restored copy first.** Existing users keep their passwords; the existing "Admin" becomes "Pharmacy Admin"; existing cashiers get the standard cashier set (which no longer includes stock adjustment); everyone must sign in again once.
1. Fresh backup, and check it restores.
2. `npm run platform:verify-integrity -- --save before-m2.json`
3. Apply the two steps in order:
   ```
   npx prisma db execute --file prisma/migrations/20261008100000_m2_roles/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261008100000_m2_roles
   npx prisma db execute --file prisma/migrations/20261008100100_m2_platform/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261008100100_m2_platform
   ```
4. `npm run platform:verify-integrity -- --compare before-m2.json` must print `RESULT: IDENTICAL`; `npm run db:reconcile-suppliers` must print `RESULT: CLEAN`.
5. Deploy this build, then create the first Super Admin (above).

## Free trial and subscription (M3)

**Status** is calculated from dates every time (never stored), with the precedence **SUSPENDED > ACTIVE > TRIAL > EXPIRED**:
- **TRIAL** — every pharmacy starts with exactly 14 days (336 hours, not rounded to midnight). A new pharmacy's trial starts when the Super Admin creates it; an existing installation's pharmacy gets its trial when the M3 migration is applied (database clock).
- **ACTIVE** — a paid period covers now. Paid periods are created by payment approval / manual activation in M4; M3 only shows them.
- **EXPIRED** — the trial (and any paid time) has ended. **Nothing is deleted or hidden**: every page and report stays viewable and printable (invoices, receipts, ledgers), but every sale, purchase, payment, return, stock change, void, reconciliation fix, profile change or other business change is refused (HTTP 402). Still allowed: sign out, change your own password, and Users & Permissions for the Pharmacy Admin. The Billing page goes to the Subscription page.
- **SUSPENDED** — set by the Super Admin. Users can sign in but reach only Subscription, Support and Change Password; every business API is refused (403).
- The Super Admin is never blocked.

**Screens:** a status banner on every page (warnings at 7, 3 and 1 days left; red when expired or suspended), a dashboard card, and the **Subscription** page for the Pharmacy Admin (status, exact dates in Nepal time, plans, full history). Cashiers see the banner and a notice to contact their Pharmacy Admin. Super Admin: subscription status on the platform dashboard and pharmacy list, the pharmacy detail page (history + **Extend trial**), and **Plans** (create, price, months, activate/deactivate; never deleted).

**Trial extension** (Super Admin only; 1–365 days — quick buttons for 1 month = 30, 3 months = 90, 6 months = 180 and 1 year = 365 days; reason required): a running trial is extended from its current end; an ended trial is extended from now; refused while a paid period runs. The original trial start/end can never change, and every extension is kept permanently in the history and audit log (the database refuses edits and deletes).

**Recovery tool** (if nobody can sign in as Super Admin), on the server:
```
npm run platform:extend-trial -- --pharmacy 1 --days 7 --reason "Waiting for payment"
```

**Safeguards:** if no active Super Admin exists, enforcement pauses (and says so) so a shop can never be locked out with nobody able to extend. `SUBSCRIPTION_ENFORCEMENT=off` disables enforcement **only outside production** (test installations; a red banner shows it); in production it is ignored.

### Upgrading an existing database to M3
After the M2 upgrade, in a maintenance window. **Test on a restored copy first.** Note: the pharmacy's 14-day trial starts at the moment this migration runs, so apply it when you are ready to go live with this build.
1. Fresh backup, and check it restores.
2. Create the Super Admin first if there is none (`npm run platform:create-superadmin`, see M2).
3. `npm run platform:verify-integrity -- --save before-m3.json`
4. Apply:
   ```
   npx prisma db execute --file prisma/migrations/20261009000000_m3_subscriptions/migration.sql --schema prisma/schema.prisma
   npx prisma migrate resolve --applied 20261009000000_m3_subscriptions
   ```
5. `npm run platform:verify-integrity -- --compare before-m3.json` must print `RESULT: IDENTICAL`; `npm run db:reconcile-suppliers` must print `RESULT: CLEAN`. Then deploy this build.

## Import / Export — Excel and CSV (M4)

Menu **Import / Export**. Import is for the Pharmacy Admin; Export for anyone given the **Export** permission (cashiers: off by default), and only for data that user may view. Cost columns (purchase price, stock value) appear only for users allowed to see cost.

**Import** (`.xlsx` first sheet, or `.csv` UTF-8; up to 5 MB / 5,000 rows):
1. Choose what to import and download its **template** (Excel version has a Help sheet for every column).
2. Upload the filled file → **preview**: every row is ✅ OK, ⚠ Duplicate or ❌ Error with the exact column and problem. **Nothing is saved yet.**
3. **Import** (or **Import valid rows only** when some rows have errors) — everything is saved together in one step, or nothing is. **Cancel** discards the preview.
4. Every import stays in the **Import history** (who, when, file, counts, what was created). Uploading a file that was already imported shows a warning and asks for confirmation.

Templates:
- **Medicines & Stock** — new medicines (SKU automatic when blank), and stock. A row with **Supplier + Invoice Number** is recorded as a **purchase** through exactly the same code as the Purchases page (rows with the same supplier and invoice become one purchase, credit / unpaid): stock + free quantity, stock movement, supplier ledger and FIFO. Example: Quantity 100 + Free Quantity 10 → stock +110, supplier owed for 100 only. A row **without an invoice** is **opening stock** (already in the shop): stock is added with no purchase and no amount owed. Existing medicines are matched (SKU, then barcode, then name + strength + manufacturer) and never duplicated or overwritten (optional: fill empty fields only). An existing batch keeps its expiry date (a different one is an error). An invoice already recorded for that supplier is an error, and one bad row skips its whole invoice.
- **Purchases (lines)** — invoices for medicines that already exist, with an optional Paid Amount (+ method) applied to the oldest dues first (FIFO) with a receipt, like the Purchases page.
- **Suppliers** (opening balance enters the supplier ledger; same name or PAN = duplicate) and **Customers** (opening balance = amount due; same name + phone = duplicate).
- Columns in the approved spec that this version does not store yet — **Brand, HSN/SAC, VAT/Tax %, MRP, Invoice Date** — are recognised, and any value in them is shown as a warning ("not stored"), never silently used.

**Export** (`.xlsx` or `.csv`, file name `PH-0001-<data>-YYYYMMDD-HHmm`): Medicines & Stock (re-importable as opening stock), Stock (current), Stock Movements, Purchases, Purchase Returns, Suppliers, Supplier Payments & Allocations, Sales, Sales Returns, Customers. Purchases, sales, returns, payments and movements can be limited to a date range. The supplier ledger keeps its own CSV export on the supplier page. Exports never contain another pharmacy's rows; cells that would act as spreadsheet formulas are neutralised. Exports stay available while a subscription is expired (read-only); imports do not.

### Upgrading an existing database to M4
Adds one table (`ImportJob`) and changes nothing else; the subscription/trial is not touched.
```
npm run platform:verify-integrity -- --save before-m4.json
npx prisma db execute --file prisma/migrations/20261010000000_m4_import_jobs/migration.sql --schema prisma/schema.prisma
npx prisma migrate resolve --applied 20261010000000_m4_import_jobs
npm run platform:verify-integrity -- --compare before-m4.json   # must print RESULT: IDENTICAL
```

## Tests
Integration tests run against a real, disposable PostgreSQL database (wiped and migrated on every run; its name must contain "test"). Put it in `.env.test` (copy `.env.test.example`) — works on Windows too — or set `TEST_DATABASE_URL`:
```
npm test
npm run typecheck
npm run lint
npm run check      # lint + types + prisma validate + tests + production build
```

## Demo data
RC3: `npm run db:seed-sample` adds safe sample data for development (suppliers, VAT-exempt and taxable medicines with MRP, purchases, an open purchase draft, customers). It refuses production, databases whose name lacks dev/test/demo/training, and pharmacies that already have purchases or sales.

`npm run db:seed` prepares a new installation in one step:
- the first pharmacy (`PH-0001`, with a sample profile) and its 14-day free trial;
- its protected **Pharmacy Admin**: `admin` / `admin123`;
- the platform **Super Admin**: `superadmin` / `superadmin123` (or `SUPER_ADMIN_USERNAME` / `SUPER_ADMIN_PASSWORD` if set; in production a password of 12+ characters is required).

Both accounts must choose their own password at first sign-in. Running the seed again changes nothing that already exists (passwords, profile and trial are kept). An admin can add ~15 demo medicines with batches to **their own** pharmacy via `POST /api/seed` once logged in (some already expired or low on stock, for testing the dashboard and reports).

## Printing invoices
After completing a sale on the Billing page, click **"Print last invoice"**, or open any invoice from **Sales History**. The print view auto-opens your browser's print dialog; you can print to paper or "Save as PDF."

## Security notes for production use
This app now has working authentication, but before real pharmacy use you should still add: HTTPS everywhere, rate limiting on `/api/auth/login`, encrypted database backups and barcode scanning support. Session tokens expire after 12 hours; adjust in `lib/auth.ts` if needed.

## Deployment
Build with `npm run build` and serve with `npm start`. Use a managed PostgreSQL database, set `SESSION_SECRET` and `DATABASE_URL` as environment variables, and serve over HTTPS.
