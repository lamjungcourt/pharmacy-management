# RC3.2 (Phase D) — Windows testing guide: Purchase Invoice Amendment

**Status: development / testing build. NOT deployed. NOT for the live pharmacy database.**
Use a *separate development database* on the test laptop, exactly as in `WINDOWS-11-SETUP.md`.

What is new to test: an invoice that was already saved can now get **missing medicines added**
(and lines corrected or removed) without re-entering it. Plus the VAT period lock (server side)
that protects invoices in a filed VAT period.

---

## 1. Install (new laptop) or upgrade (laptop that already has RC3)

**New laptop:** follow `docs/WINDOWS-11-SETUP.md` from the top (sections 1–6). Nothing else is needed.

**Laptop that already runs RC3 (1.3.1-rc3):** unzip this build into a *new* folder, copy your old
`.env` and `.env.test` into it, then in PowerShell inside the new folder:

```powershell
npm ci                       # new test-only packages were added (jsdom, Testing Library)
npx prisma generate
npm run db:migrate:deploy    # applies ONE new migration: 20261209000000_vat_period_lock
npm run db:seed-sample       # optional, only on an empty dev database (see the setup guide)
npm run dev                  # or: npm run build ; npm start
```

The migration only adds one empty (NULL) column, `Pharmacy.vatLockedThrough`. NULL means "no VAT
lock", so nothing behaves differently until you set a date. It does not change or delete data.
**Never run this on the live database** — production migration needs its own approval.

## 2. Run the automated checks (do this first)

```powershell
npm run lint        # 0 errors expected (warnings are style only)
npm run typecheck
npm test            # wipes the pharmacy_test database each run; ~545 tests
npm run build
```

Please send back the **pass/fail line** of each, and the exact text of anything that fails.

## 3. Where to find the feature

Sign in as the **Pharmacy Admin** → **Purchases** → open any purchase.

* **➕ Add medicines** button in the toolbar (top of the invoice), or
* **✏️ Edit purchase → ➕ Add medicines / amend items…**

Only a **Pharmacy Admin** sees these buttons. A cashier must not (test T14).

The dialog has three steps: **1 Edit → 2 Review impact and confirm → 3 Done**. Nothing is saved
until you press **Confirm amendment** on step 2.

## 4. Test scenarios

Use the sample data (`npm run db:seed-sample`): purchase **SMP-INV-001** (credit, supplier "Sample
Pharma Distributors", 2 % invoice discount, landed charges 50) and **SMP-INV-002**. Write down
what you see; tick when it matches "Expected".

| # | Do this | Expected |
|---|---|---|
| T1 | Open SMP-INV-001 → **➕ Add medicines**. Type `para` in the search box. | A list appears after 2 letters, showing name, strength, stock. Inactive medicines never appear. Arrow keys + Enter also select. |
| T2 | Pick **Cetirizine**. Fill batch no. `T2-B1`, expiry date, quantity 20, buying rate 1.5. Click **Review impact**. | Step 2 shows *Invoice totals* (Now / After / Change), the added line, and **Stock and batches** with a *new batch* row (stock 0 → 20). |
| T3 | On step 2 check the numbers: subtotal, discount, VAT, landed charges, rounding, total, paid, *Supplier due*. | "After" total = old total + the new line (+ share of discount/landed charges). Supplier balance shows before → after. Existing payments are not touched. |
| T4 | This invoice has a 2 % discount and landed charges, so you will usually also see **"Existing lines whose values change"** and a yellow tick-box. Try **Confirm** without the reason, then without the tick. | Each time it explains what is missing; nothing is saved. |
| T5 | Write a reason, tick the box, press **Confirm amendment** once. | "✅ Purchase … amended". The invoice page now lists the new line; the original lines keep their numbers. Supplier due went up by the same amount. |
| T6 | Check **Stock** for Cetirizine. | A new batch `T2-B1` with quantity 20. Other batches unchanged. |
| T7 | Open **Audit Log** (admin menu). | A `PURCHASE_AMENDED` entry with your reason, before/after totals, stock movements, supplier balance. No password anywhere. |
| T8 | Amend again: **join an existing batch** — add Paracetamol, tap an existing batch chip under the row, quantity 5, buying rate *different* from the batch. | Review says the batch **keeps** its rate and this line records its own. Stock of that batch rises by 5. |
| T9 | Add a medicine into an existing batch but type a **different expiry date**. | Refused with a clear message (expiry must match the batch). Nothing saved. |
| T10 | Edit a line (change quantity), and **Remove** another line, in one amendment. | Review shows *changed* and *removed* tables and the stock change per batch. After confirming, only those lines moved stock. |
| T11 | Sell some stock of a batch (POS), then try to **remove / reduce** the purchase line for it below what is left. | Refused: "Not enough stock … some of it has been sold". Nothing changes. |
| T12 | Double-click **Confirm amendment** quickly. | Saved **once** (check stock and Audit Log: one entry). |
| T13 | While the dialog is on step 2, open the same purchase in a second browser tab and amend it there first. Then press Confirm in the first tab. | "This invoice … changed since you opened it … review again." Nothing saved twice. |
| T14 | Sign in as a **cashier**. Open a purchase. | No Add/Amend buttons. |
| T15 | **Cash purchase (no supplier):** record a new purchase with *no supplier*, fully paid. Amend it by adding a line. | Step 2 asks you to **type the exact cash difference yourself** (e.g. `100.00`) and your **password**. A wrong amount or password is refused. After success the invoice stays fully paid at the new total. For a reduction type a **negative** number (refund). |
| T16 | **Supplier advance:** pay a supplier *more* than they are owed (Suppliers → Record payment) so an advance exists, then try to *raise* an old fully-paid invoice of theirs. | Refused: an amendment never uses a supplier advance. |
| T17 | A purchase that has a **purchase return**, or that received a **later payment**. | Opening Add medicines shows why it cannot be amended. |
| T18 | Kill the network (turn off Wi-Fi) just as you press Confirm, then turn it back on and press **Try again**. | Message says it is safe; the amendment is applied **once**. |
| T19 | **VAT lock** (dev database only): in a SQL window run `UPDATE "Pharmacy" SET "vatLockedThrough" = CURRENT_DATE;` Then open any purchase dated today or earlier. | Add medicines is refused: "VAT period is locked through …". Voiding and editing lines are refused too; changing notes still works. Undo with `UPDATE "Pharmacy" SET "vatLockedThrough" = NULL;`. (There is no settings screen for the lock yet — see limits.) |
| T20 | Old method still works: **Edit purchase** → tick "Older method — replaces every line". | Behaves exactly as in RC3. |

## 5. Known limits of this build (so you do not report them as bugs)

* There is **no screen for the VAT lock settings yet** (the server route exists; use the SQL in T19 for testing).
* CC Rate is still shown on the old purchase forms (its removal is a later phase).
* Purchases that received a later supplier payment, or have a return, cannot be amended (by design).
* Reducing/removing a line is allowed only while that batch still holds the stock.
* The new dialog does not change the supplier invoice number, supplier or date (use Edit purchase for the invoice number).
* The screens were checked with automated browser-style tests, **not yet by a person on Windows**. That is what this test round is for.

## 6. What to send back

For every scenario: **pass / fail**, a screenshot of any message that surprised you, and for a
failure the invoice number and the time. The text of `npm test` / `npm run build` failures, if any.
