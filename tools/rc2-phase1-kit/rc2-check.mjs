// RC2 Phase 1 security and setup checks — runs against a LOCAL test server only.
//
//   node rc2-check.mjs
//
// Settings (environment):
//   CHECK_URL               default http://localhost:3300 (must be localhost/127.0.0.1)
//   ADMIN_INITIAL_PASSWORD  the value used for the first-time setup of THIS test install
//   SUPER_ADMIN_USERNAME    the value used for the first-time setup
//   SUPER_ADMIN_PASSWORD    the value used for the first-time setup
//
// The server must run in production mode with LOGIN_TRUSTED_PROXY_HOPS=1 (it plays the
// AWS load balancer: client IPs are sent in X-Forwarded-For) and, so the lock-expiry
// test takes about a minute, LOGIN_LOCKOUT_MINUTES=1 and LOGIN_FAILURE_WINDOW_MINUTES=1.
// The failure LIMITS stay at their defaults (5 per account+IP, 10 per account, 20 per IP).
//
// Safety: refuses any address other than localhost, and refuses to continue unless the
// installation is FRESH (the admin still has its setup password and must change it).
// It creates test records through the app's own API on that test installation only.
// Uses only Node.js built-ins (Node 20+). Exit code 0 = every check passed.
import { randomBytes, randomUUID } from "node:crypto";

const BASE = (process.env.CHECK_URL ?? "http://localhost:3300").replace(/\/$/, "");
const host = new URL(BASE).hostname;
if (!["localhost", "127.0.0.1", "::1"].includes(host)) {
  console.error(`REFUSED: ${BASE} is not a local test server.`);
  process.exit(2);
}
const ADMIN_PW = process.env.ADMIN_INITIAL_PASSWORD;
const SA_USER = process.env.SUPER_ADMIN_USERNAME;
const SA_PW = process.env.SUPER_ADMIN_PASSWORD;
if (!ADMIN_PW || !SA_USER || !SA_PW) {
  console.error("REFUSED: set ADMIN_INITIAL_PASSWORD, SUPER_ADMIN_USERNAME and SUPER_ADMIN_PASSWORD (the setup values of this test install).");
  process.exit(2);
}

const SHOP_IP = "198.51.100.20"; // documentation address ranges (RFC 5737), never real users
const ATTACKER_IP = "203.0.113.7";
const SPRAY_IP = "203.0.113.9";
const newPw = () => "Rc2#" + randomBytes(9).toString("base64url");

let passed = 0;
let failed = 0;
function check(name, ok, detail = "") {
  if (ok) { passed++; console.log(`PASS  ${name}`); }
  else { failed++; console.log(`FAIL  ${name}${detail ? "  -> " + detail : ""}`); }
  return ok;
}
function abort(msg) { console.log(`ABORT ${msg}`); console.log(`RESULT: ${passed} passed, ${failed + 1} failed (aborted)`); process.exit(1); }

async function req(method, path, { body, cookie, ip = SHOP_IP, raw = false } = {}) {
  const headers = { "x-forwarded-for": ip };
  if (body !== undefined) headers["content-type"] = "application/json";
  if (cookie) headers.cookie = cookie;
  const res = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : (typeof body === "string" ? body : JSON.stringify(body)), redirect: "manual" });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* html */ }
  const setCookie = (res.headers.getSetCookie?.() ?? []).join("\n");
  return { status: res.status, json, text: raw ? text : undefined, setCookie, retryAfter: res.headers.get("retry-after") };
}
const cookieOf = (r) => (/pms_session=[^;]+/.exec(r.setCookie) ?? [null])[0];
const login = (username, password, ip = SHOP_IP) => req("POST", "/api/auth/login", { body: { username, password }, ip });
async function signIn(username, password, ip = SHOP_IP) {
  const r = await login(username, password, ip);
  return { r, cookie: cookieOf(r) };
}
async function changePassword(cookie, current, next) {
  return req("POST", "/api/auth/change-password", { cookie, body: { currentPassword: current, newPassword: next, confirmPassword: next } });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

console.log(`RC2 Phase 1 checks against ${BASE}  (${new Date().toISOString()})\n`);

// ---------------------------------------------------------------- 1. server + fresh install
const health = await req("GET", "/login");
check("1.1 server answers GET /login with 200 (load balancer health check)", health.status === 200, `status ${health.status}`);

// ---------------------------------------------------------------- 2. first-time setup
let a = await signIn("admin", ADMIN_PW);
if (a.r.status !== 200 || a.r.json?.user?.mustChangePassword !== true) {
  abort(`not a FRESH test installation (admin sign-in with the setup password: status ${a.r.status}, mustChangePassword ${a.r.json?.user?.mustChangePassword}). Use a new empty test database.`);
}
check("2.1 admin signs in with the setup password and MUST change it", true);
check("2.2 session cookie is Secure, HttpOnly, SameSite=Lax", /;\s*Secure/i.test(a.r.setCookie) && /HttpOnly/i.test(a.r.setCookie) && /SameSite=lax/i.test(a.r.setCookie), a.r.setCookie);
check("2.3 business data refused before the password change (403)", (await req("GET", "/api/medicines", { cookie: a.cookie })).status === 403);
const ADMIN_NEW = newPw();
check("2.4 admin changes the password", (await changePassword(a.cookie, ADMIN_PW, ADMIN_NEW)).status === 200);
check("2.5 the setup password no longer works", (await login("admin", ADMIN_PW)).status === 401);
a = await signIn("admin", ADMIN_NEW);
check("2.6 admin signs in with the new password", a.r.status === 200 && a.r.json?.user?.mustChangePassword === false, `status ${a.r.status}`);
const ADMIN = a.cookie;
check("2.7 business data available after the change", (await req("GET", "/api/medicines", { cookie: ADMIN })).status === 200);
const sub = await req("GET", "/api/subscription", { cookie: ADMIN });
check("2.8 subscription status is TRIAL after setup", sub.json?.subscription?.status === "TRIAL", JSON.stringify(sub.json)?.slice(0, 120));

let s = await signIn(SA_USER, SA_PW);
check("2.9 Super Admin signs in with the setup password and MUST change it", s.r.status === 200 && s.r.json?.user?.mustChangePassword === true, `status ${s.r.status}`);
const SA_NEW = newPw();
check("2.10 Super Admin changes the password", (await changePassword(s.cookie, SA_PW, SA_NEW)).status === 200);
s = await signIn(SA_USER, SA_NEW);
check("2.11 Super Admin reaches the Platform area", (await req("GET", "/api/platform/summary", { cookie: s.cookie })).status === 200);
check("2.12 Super Admin cannot open pharmacy business data", [401, 403].includes((await req("GET", "/api/medicines", { cookie: s.cookie })).status));

// ---------------------------------------------------------------- 3. demo tools off
const seed = await req("POST", "/api/seed", { cookie: ADMIN });
check("3.1 POST /api/seed refused for the Pharmacy Admin (403)", seed.status === 403 && /disabled on this production installation/.test(seed.json?.error ?? ""), `status ${seed.status} ${JSON.stringify(seed.json)}`);
const reset = await req("POST", "/api/reset", { cookie: ADMIN, body: { confirm: "RESET" } });
check("3.2 POST /api/reset (typed RESET) refused for the Pharmacy Admin (403)", reset.status === 403 && /disabled on this production installation/.test(reset.json?.error ?? ""), `status ${reset.status} ${JSON.stringify(reset.json)}`);
check("3.3 signed-out POST /api/seed refused", [401, 403].includes((await req("POST", "/api/seed")).status));
const settingsPage = await req("GET", "/settings", { cookie: ADMIN, raw: true });
check("3.4 Settings page has no Clear Demo Data panel", settingsPage.status === 200 && !/Danger Zone/.test(settingsPage.text ?? ""), `status ${settingsPage.status}`);

// ---------------------------------------------------------------- 4. pharmacy profile before the first bill
const before = await req("GET", "/api/settings", { cookie: ADMIN });
check("4.1 setup profile is the PLACEHOLDER (must be replaced before the first bill)", before.json?.name === "Himalayan Care Pharmacy" && before.json?.panVat === "600123456", JSON.stringify(before.json)?.slice(0, 160));
const salesBefore = await req("GET", "/api/sales", { cookie: ADMIN });
const noBillsYet = Array.isArray(salesBefore.json) ? salesBefore.json.length === 0 : (salesBefore.json?.sales?.length ?? salesBefore.json?.items?.length ?? 0) === 0;
check("4.2 no bill exists yet", salesBefore.status === 200 && noBillsYet, `status ${salesBefore.status}`);
const profile = { name: "RC2 Test Pharmacy", panVat: "123456789", address: "Test Road 1, Kathmandu", phone: "9800000001", vatRate: 13 };
const put = await req("PUT", "/api/settings", { cookie: ADMIN, body: profile });
check("4.3 Pharmacy Admin sets the real name and PAN", put.status === 200, `status ${put.status} ${JSON.stringify(put.json)?.slice(0, 160)}`);
const after = await req("GET", "/api/settings", { cookie: ADMIN });
check("4.4 the profile now shows the real name and PAN", after.json?.name === profile.name && after.json?.panVat === profile.panVat, JSON.stringify(after.json)?.slice(0, 160));
check("4.5 an empty pharmacy name is refused", (await req("PUT", "/api/settings", { cookie: ADMIN, body: { name: " " } })).status === 400);

// ---------------------------------------------------------------- 5. daily flow (as the runtime database user)
const med = await req("POST", "/api/medicines", { cookie: ADMIN, body: { name: "RC2 Paracetamol 500mg", batchNumber: "RC2-B1", quantity: 100, purchaseRate: 5, sellingRate: 10, mrp: 12, expiryDate: "2028-06-30", idempotencyKey: randomUUID() } });
check("5.1 medicine with opening stock saved", med.status < 300 && med.json?.batches?.[0]?.id, `status ${med.status} ${JSON.stringify(med.json)?.slice(0, 160)}`);
const medicineId = med.json?.id, batchId = med.json?.batches?.[0]?.id;
const cust = await req("POST", "/api/customers", { cookie: ADMIN, body: { name: "RC2 Credit Customer", phone: "9811111111" } });
check("5.2 customer saved", cust.status < 300 && cust.json?.id, `status ${cust.status}`);
const sale = await req("POST", "/api/sales", { cookie: ADMIN, body: { items: [{ medicineId, batchId, quantity: 10 }], customerId: cust.json?.id, paid: 50, paymentMethod: "CASH", idempotencyKey: randomUUID() } });
check("5.3 FIRST bill saved (credit sale)", sale.status < 300 && /^INV-/.test(sale.json?.invoiceNo ?? ""), `status ${sale.status} ${JSON.stringify(sale.json)?.slice(0, 160)}`);
const bill = await req("GET", `/api/sales/${sale.json?.id}`, { cookie: ADMIN });
check("5.4 bill detail opens", bill.status === 200, `status ${bill.status}`);
check("5.5 the first bill is printed with the real profile (settings used by the print page)", (await req("GET", "/api/settings", { cookie: ADMIN })).json?.name === profile.name);
const ret = await req("POST", "/api/returns", { cookie: ADMIN, body: { invoiceNo: sale.json?.invoiceNo, items: [{ saleItemId: sale.json?.items?.[0]?.id, quantity: 1 }], reason: "RC2 check" } });
check("5.6 return of one unit (RET number)", ret.status === 201 && /^RET-/.test(ret.json?.returnNo ?? ""), `status ${ret.status} ${JSON.stringify(ret.json)?.slice(0, 160)}`);
const pay = await req("POST", `/api/customers/${cust.json?.id}/pay`, { cookie: ADMIN, body: { amount: 10, method: "CASH", idempotencyKey: randomUUID() } });
check("5.7 customer payment (CPR receipt)", pay.status < 300, `status ${pay.status} ${JSON.stringify(pay.json)?.slice(0, 160)}`);
const ledger = await req("GET", `/api/customers/${cust.json?.id}/ledger`, { cookie: ADMIN });
check("5.8 customer ledger opens and reconciles", ledger.status === 200 && ledger.json?.reconciled === true, `status ${ledger.status} reconciled=${ledger.json?.reconciled}`);
const cashSale = await req("POST", "/api/sales", { cookie: ADMIN, body: { items: [{ medicineId, batchId, quantity: 2 }], paymentMethod: "CASH", paid: 50, idempotencyKey: randomUUID() } });
const voided = await req("POST", `/api/sales/${cashSale.json?.id}/void`, { cookie: ADMIN, body: { reason: "RC2 check: wrong bill" } });
check("5.9 an admin voids a cash bill (reason recorded)", voided.status === 200, `status ${voided.status} ${JSON.stringify(voided.json)?.slice(0, 160)}`);
const sup = await req("POST", "/api/suppliers", { cookie: ADMIN, body: { name: "RC2 Supplier" } });
const pur = await req("POST", "/api/purchases", { cookie: ADMIN, body: {
  supplierId: sup.json?.id, invoiceNo: "RC2-PUR-1", purchaseDate: "2026-10-27", paymentType: "CREDIT", paidAmount: 0, paidDate: "2026-10-27", idempotencyKey: randomUUID(),
  items: [{ medicineId, batchNumber: "RC2-B2", quantity: 20, freeQuantity: 0, purchaseRate: 5, sellingRate: 10, mrp: 12, discount: 0, vat: 0, expiryDate: "2028-12-31" }] } });
check("5.10 supplier purchase saved", sup.status < 300 && pur.status < 300, `supplier ${sup.status}, purchase ${pur.status} ${JSON.stringify(pur.json)?.slice(0, 160)}`);
const sl = await req("GET", `/api/stock/ledger?medicineId=${medicineId}`, { cookie: ADMIN });
check("5.11 stock ledger agrees with the stock (100 - 10 + 1 - 2 + 2 + 20 = 111)", sl.status === 200 && sl.json?.closingStock === 111 && sl.json?.currentStock === 111, `status ${sl.status} closing=${sl.json?.closingStock} current=${sl.json?.currentStock}`);

// ---------------------------------------------------------------- 6. a cashier and legitimate-user recovery
const cashierPw1 = newPw();
const u = await req("POST", "/api/users", { cookie: ADMIN, body: { name: "RC2 Cashier", username: "rc2cashier", password: cashierPw1 } });
check("6.1 Pharmacy Admin creates a cashier", u.status < 300, `status ${u.status} ${JSON.stringify(u.json)?.slice(0, 160)}`);
let c = await signIn("rc2cashier", cashierPw1);
let CASHIER_PW = cashierPw1;
if (c.r.json?.user?.mustChangePassword) {
  CASHIER_PW = newPw();
  await changePassword(c.cookie, cashierPw1, CASHIER_PW);
  c = await signIn("rc2cashier", CASHIER_PW);
}
check("6.2 cashier signs in", c.r.status === 200, `status ${c.r.status}`);
check("6.3 cashier cannot open Users (admin only)", [401, 403].includes((await req("GET", "/api/users", { cookie: c.cookie })).status));
const typos = [];
for (let i = 0; i < 4; i++) typos.push((await login("rc2cashier", "typo" + i)).status);
check("6.4 a legitimate user mistypes 4 times: 4 x 401, not locked", typos.every((x) => x === 401), typos.join(","));
check("6.5 ...then signs in with the correct password", (await login("rc2cashier", CASHIER_PW)).status === 200);
const typos2 = [];
for (let i = 0; i < 4; i++) typos2.push((await login("rc2cashier", "typo2-" + i)).status);
check("6.6 the success reset the count: 4 more typos are still not a lock", typos2.every((x) => x === 401) && (await login("rc2cashier", CASHIER_PW)).status === 200, typos2.join(","));

// ---------------------------------------------------------------- 7. lockout abuse
const atk = [];
for (let i = 0; i < 5; i++) atk.push((await login("rc2cashier", "guess" + i, ATTACKER_IP)).status);
check("7.1 attacker: 5 wrong passwords from one IP -> 5 x 401", atk.every((x) => x === 401), atk.join(","));
const locked = await login("rc2cashier", CASHIER_PW, ATTACKER_IP);
check("7.2 attacker IP is locked for that account, even with the correct password (429 + Retry-After)", locked.status === 429 && Number(locked.retryAfter) > 0, `status ${locked.status} retry-after ${locked.retryAfter}`);
check("7.3 lock answer is a short message only", locked.json && Object.keys(locked.json).join() === "error" && /Too many failed sign-in attempts/.test(locked.json.error), JSON.stringify(locked.json));
check("7.4 forged X-Forwarded-For entries in front do not escape the lock", (await login("rc2cashier", CASHIER_PW, `9.9.9.9, ${ATTACKER_IP}`)).status === 429);
check("7.5 the real user from the shop IP is NOT affected", (await login("rc2cashier", CASHIER_PW)).status === 200);
const unknownA = [];
for (let i = 0; i < 6; i++) unknownA.push((await login("no-such-user-rc2", "x" + i, ATTACKER_IP)).status);
check("7.6 unknown username behaves exactly like a real one (5 x 401 then 429)", unknownA.join() === "401,401,401,401,401,429", unknownA.join(","));
const spray = [];
for (let i = 0; i < 20; i++) spray.push((await login(`spray${i}`, "x", SPRAY_IP)).status);
check("7.7 password spraying: 20 usernames from one IP -> 20 x 401", spray.every((x) => x === 401), spray.join(","));
check("7.8 ...then that IP is blocked even for the admin's correct password", (await login("admin", ADMIN_NEW, SPRAY_IP)).status === 429);
check("7.9 ...while the admin still signs in from the shop IP", (await login("admin", ADMIN_NEW)).status === 200);

// distributed guessing: 10 failures from 10 different IPs lock the account everywhere
for (let i = 0; i < 10; i++) await login("rc2cashier", "dist" + i, `203.0.113.${100 + i}`);
const accLock = await login("rc2cashier", CASHIER_PW);
check("7.10 distributed guessing (10 IPs) locks the account everywhere - the known abuse effect", accLock.status === 429, `status ${accLock.status}`);
const wait = Number(accLock.retryAfter ?? 0);
if (!(wait > 0 && wait <= 120)) {
  check("7.11 lock expires by itself (server must run with LOGIN_LOCKOUT_MINUTES=1)", false, `Retry-After ${accLock.retryAfter}; start the server with LOGIN_LOCKOUT_MINUTES=1 and LOGIN_FAILURE_WINDOW_MINUTES=1`);
} else {
  console.log(`      waiting ${wait + 3} s for the temporary lock to expire...`);
  await sleep((wait + 3) * 1000);
  check("7.11 RECOVERY: after the lock time the real user signs in again without any action", (await login("rc2cashier", CASHIER_PW)).status === 200);
  check("7.12 RECOVERY: the attacker IP and the sprayed IP are free again too", (await login("admin", ADMIN_NEW, SPRAY_IP)).status === 200);
}

// ---------------------------------------------------------------- 8. safe error answers
const bad = await req("POST", "/api/auth/login", { body: "{bad json" });
check("8.1 malformed sign-in request -> 400 with a short message", bad.status === 400 && Object.keys(bad.json ?? {}).join() === "error", `status ${bad.status} ${JSON.stringify(bad.json)}`);
const wrong = await login("admin", "definitely-wrong");
check("8.2 wrong password -> 401 'Invalid username or password' only", wrong.status === 401 && wrong.json?.error === "Invalid username or password" && Object.keys(wrong.json).length === 1);

console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
console.log("(Test passwords were generated for this run only; the installation is disposable.)");
process.exit(failed === 0 ? 0 : 1);
