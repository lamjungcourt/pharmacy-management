# Pharmacy Management System RC3 (1.3.1-rc3) — Windows 11 setup (development / testing laptop)

This guide installs the **RC3 development release** on a Windows 11 laptop for testing.
It uses a **separate development database** on the laptop itself. It never connects to,
and must never be pointed at, the live (production) pharmacy database.

Time needed: about 30–45 minutes the first time.

---

## 1. Install the required programs

| Program | Version | Where |
|---|---|---|
| **Node.js** | 22 LTS (20.12 or newer works) | <https://nodejs.org> → "LTS" → Windows Installer (.msi). Keep the default options. |
| **PostgreSQL** | 16 (15–17 work) | <https://www.postgresql.org/download/windows/> → EDB installer. Remember the password you give the `postgres` user. Keep port **5432**. Stack Builder is not needed. |
| **Git** (optional) | latest | <https://git-scm.com/download/win> — only if you want to track your own changes. |

After installing, **close and reopen** PowerShell, then check:

```powershell
node -v      # v22.x.x  (must be v20.12 or newer)
npm -v
psql --version
```

If `psql` is "not recognized", add `C:\Program Files\PostgreSQL\16\bin` to the PATH
(Start → "Edit the system environment variables" → Environment Variables → Path → New),
then reopen PowerShell.

## 2. Unpack the release

1. Copy `pharmacy-management-rc3-dev-….zip` to the laptop.
2. **Check the file is complete** (compare with the SHA256 given with the release):
   ```powershell
   Get-FileHash .\pharmacy-management-rc3-dev-*.zip -Algorithm SHA256
   ```
3. Right-click the ZIP → **Extract All…** → e.g. `C:\PharmacyRC3`.
   Avoid OneDrive-synced folders (Desktop / Documents are often synced) — they slow down
   `npm install` and can lock files.

The project folder is then `C:\PharmacyRC3\pharmacy-management`.

## 3. Create the development and test databases

Open **PowerShell** and run (enter the `postgres` password when asked). Choose your own
passwords instead of the examples:

```powershell
psql -U postgres -h localhost -c "CREATE ROLE pms_dev LOGIN PASSWORD 'choose-a-dev-password' CREATEDB;"
psql -U postgres -h localhost -c "CREATE DATABASE pharmacy_dev OWNER pms_dev;"
psql -U postgres -h localhost -c "CREATE DATABASE pharmacy_test OWNER pms_dev;"
```

* `pharmacy_dev` — the database the app uses on this laptop.
* `pharmacy_test` — used only by the automated tests; **it is wiped on every test run**.

## 4. Configure the app

```powershell
cd C:\PharmacyRC3\pharmacy-management
Copy-Item .env.example .env
Copy-Item .env.test.example .env.test
notepad .env
```

In `.env` set at least:

```
DATABASE_URL="postgresql://pms_dev:choose-a-dev-password@localhost:5432/pharmacy_dev?schema=public"
SESSION_SECRET="<a long random string>"
```

A random string for `SESSION_SECRET` (copy the output into `.env`):

```powershell
[Convert]::ToBase64String((1..32 | ForEach-Object { Get-Random -Maximum 256 }))
```

Leave `SUPER_ADMIN_PASSWORD` and `ADMIN_INITIAL_PASSWORD` as they are for development
(the defaults are used and both accounts must choose a new password at first sign-in).

Then `notepad .env.test` and set:

```
TEST_DATABASE_URL="postgresql://pms_dev:choose-a-dev-password@localhost:5432/pharmacy_test?schema=public"
```

## 5. Install and set up the database

```powershell
npm ci                 # installs exact dependency versions (needs internet, ~2–5 min)
npm run setup:dev      # prisma generate + all migrations + first pharmacy and accounts
npm run db:seed-sample # optional: sample suppliers, medicines (some VAT-exempt), purchases, a draft
```

`npm run db:seed-sample` refuses to run unless the database name contains `dev`, `test`,
`demo` or `training`, and refuses if the pharmacy already has purchases or sales.

## 6. Start the app

Development mode (shows errors in detail, reloads on code changes):

```powershell
npm run dev
```

Or a production build (faster, as it will run in the shop):

```powershell
npm run build
npm start
```

Open <http://localhost:3000>. Sign in with:

* **Pharmacy Admin:** `admin` / `admin123`
* **Super Admin:** `superadmin` / `superadmin123`

Both must choose a new password at first sign-in.

### Use from another computer / phone on the same Wi-Fi

`npm start` listens on all network addresses. Find the laptop's IP with `ipconfig`
(IPv4 Address, e.g. 192.168.1.20) and open `http://192.168.1.20:3000` on the other
device. Windows Firewall will ask the first time — allow **Private networks** only.
For HTTPS on the LAN see `docs/LAN-HTTPS-SETUP.txt`.

## 7. Run the checks (recommended before Monday's testing)

```powershell
npm run lint           # 0 errors expected (warnings are style only)
npm run typecheck
npm run prisma:validate
npm test               # uses pharmacy_test from .env.test — wipes it
npm run build
```

or everything in one go: `npm run check`.

## 8. Daily use tips

* **Stop** the app: press `Ctrl + C` in the PowerShell window.
* **Back up** the development database:
  ```powershell
  pg_dump -U pms_dev -h localhost -F c -f "$HOME\Documents\pharmacy_dev_$(Get-Date -Format yyyyMMdd_HHmm).dump" pharmacy_dev
  ```
  Restore into an empty database with `pg_restore -U pms_dev -h localhost -d pharmacy_dev <file>`.
  Keep backups outside the project folder and never put them in a release ZIP.
* **Purchase drafts** are stored in the database: closing the browser, a power cut or
  restarting the laptop does not lose them (Purchases → Purchase drafts → Resume / Edit).

## 9. Troubleshooting

| Problem | Fix |
|---|---|
| `P1001: Can't reach database server` | PostgreSQL service not running: Start → Services → `postgresql-x64-16` → Start. Check the password / port in `.env`. |
| `password authentication failed` | The password in `DATABASE_URL` does not match the one used in step 3. |
| `npm ci` fails with EPERM / file locked | Close VS Code / antivirus scan of the folder, move the folder out of OneDrive, run again. |
| Port 3000 already in use | `npm run dev -- -p 3001` (or `npx next start -p 3001`). |
| `Refusing to run tests against …` | `.env.test` must point at a database whose name contains `test`, not at `pharmacy_dev`. |
| Prisma engine download fails | The first `npm ci` / `prisma generate` downloads Prisma's engine from binaries.prisma.sh — allow it through the firewall / proxy. |
| A sale is refused "has no VAT classification yet" | Medicines → VAT filter "Not classified" → select → *Mark VAT applicable / exempt* (admin, reason), or choose a rule in Pharmacy Profile → "Medicines without a VAT classification". |
| A sale is refused "above the MRP" | Settings → MRP ceiling is on (default). Correct the batch price (Medicines → medicine → Batches → Edit price) or switch the ceiling off in Pharmacy Profile. |

## Never do this on the test laptop

* Do not put the **production** `DATABASE_URL` in `.env` or `.env.test`.
* Do not run `npm test` against any database you care about — it is wiped.
* Do not copy `.env` files or database dumps into ZIPs you send to others.
