// @vitest-environment jsdom
// RC3.2 Phase D: the amendment screens, rendered in jsdom and wired (through a fetch shim) to the REAL
// API route handlers and the disposable test database. These tests drive what a person clicks and types;
// they are not a substitute for looking at the screens in a real browser.
import "./jsdom-node-realm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { testDb as db, testPharmacy, makePharmacy } from "./db";
import { asAdmin, asCashier, call, key, loginAs, makeMedicine, makeSupplier, makeUser } from "./helpers";
import { amendNow, items, makePurchase, newLine } from "./rc3-2-amend-helpers";
import { hashPassword } from "@/lib/auth";
import PurchaseAmendModal from "@/components/PurchaseAmendModal";
import PurchaseEditModal from "@/components/PurchaseEditModal";
import MedicinePicker from "@/components/MedicinePicker";
import * as amendApi from "@/app/api/purchases/[id]/amend/route";
import * as medicinesApi from "@/app/api/medicines/route";
import * as settingsApi from "@/app/api/settings/route";
import * as meApi from "@/app/api/auth/me/route";
import * as supplierPayments from "@/app/api/suppliers/[id]/payments/route";
import * as purchaseReturns from "@/app/api/purchase-returns/route";

const PW = "Correct-horse-9";
type Hooks = { dropResponseOnce?: (body: { dryRun?: boolean } | null) => boolean };
const log: { method: string; path: string; body: any }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any

function installFetch(hooks: Hooks = {}) {
  let dropped = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = new URL(String(input), "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const text = typeof init?.body === "string" ? init.body : undefined;
    const body = text ? JSON.parse(text) : null;
    log.push({ method, path: u.pathname, body });
    const req = new Request(u.toString(), { method, headers: init?.headers as HeadersInit, body: text });
    const m = u.pathname.match(/^\/api\/purchases\/(\d+)\/amend$/);
    if (m) {
      const res = await (method === "GET" ? amendApi.GET(req, { params: Promise.resolve({ id: m[1] }) }) : amendApi.POST(req, { params: Promise.resolve({ id: m[1] }) }));
      if (method === "POST" && !dropped && hooks.dropResponseOnce?.(body)) {
        dropped = true;
        throw new TypeError("Failed to fetch"); // the server DID process it; the answer never arrived
      }
      return res;
    }
    if (u.pathname === "/api/medicines") return medicinesApi.GET(req);
    if (u.pathname === "/api/settings") return settingsApi.GET();
    if (u.pathname === "/api/auth/me") return meApi.GET();
    throw new Error(`unmocked fetch ${method} ${u.pathname}`);
  });
}
const executes = () => log.filter((l) => l.method === "POST" && l.path.endsWith("/amend") && l.body?.dryRun === false);
const previews = () => log.filter((l) => l.method === "POST" && l.path.endsWith("/amend") && l.body?.dryRun === true);

beforeEach(() => { log.length = 0; installFetch(); });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

async function base(o: { supplier?: boolean; paid?: number; terms?: Record<string, unknown> } = {}) {
  const sup = o.supplier === false ? null : await makeSupplier();
  const a = await makeMedicine("UiA");
  const b = await makeMedicine("UiB");
  const p = await makePurchase({
    supplierId: sup?.id, paid: o.paid, terms: o.terms, invoiceNo: o.supplier === false ? undefined : "V-UI-1",
    lines: [{ medicineId: a.id, batchNumber: `UA-${a.id}`, quantity: 10, purchaseRate: 10 }, { medicineId: b.id, batchNumber: `UB-${b.id}`, quantity: 5, purchaseRate: 20 }],
  });
  return { sup, a, b, p };
}
const open = async (purchaseId: number, props: Partial<{ onClose: () => void; onDone: (m: string) => void }> = {}) => {
  const onClose = props.onClose ?? vi.fn();
  const onDone = props.onDone ?? vi.fn();
  render(<PurchaseAmendModal purchaseId={purchaseId} onClose={onClose} onDone={onDone} />);
  await screen.findByTestId("amend-edit");
  return { onClose, onDone, user: userEvent.setup() };
};
async function addMedicine(user: ReturnType<typeof userEvent.setup>, m: { id: number; name: string }, f: { batch: string; qty: string; buy: string; sell?: string; expiry?: string; vat?: string }) {
  await user.type(screen.getByTestId("medicine-picker-input"), m.name.slice(0, 6));
  await user.click(await screen.findByTestId(`picker-option-${m.id}`));
  await user.type(screen.getByLabelText(`Batch number for new line ${m.name}`), f.batch);
  fireEvent.change(screen.getByLabelText(`Expiry date for new line ${m.name}`), { target: { value: f.expiry ?? "2029-06-30" } });
  await user.type(screen.getByLabelText(`Quantity for new line ${m.name}`), f.qty);
  await user.clear(screen.getByLabelText(`Buying rate for new line ${m.name}`));
  await user.type(screen.getByLabelText(`Buying rate for new line ${m.name}`), f.buy);
  if (f.sell) { await user.clear(screen.getByLabelText(`Selling rate for new line ${m.name}`)); await user.type(screen.getByLabelText(`Selling rate for new line ${m.name}`), f.sell); }
  if (f.vat !== undefined) { await user.clear(screen.getByLabelText(`VAT percent for new line ${m.name}`)); if (f.vat) await user.type(screen.getByLabelText(`VAT percent for new line ${m.name}`), f.vat); }
}
const review = async (user: ReturnType<typeof userEvent.setup>) => { await user.click(screen.getByTestId("amend-review-btn")); return screen.findByTestId("amend-review"); };
const rowText = (id: string) => screen.getByTestId(id).textContent ?? "";

describe("MedicinePicker", () => {
  it("searches the pharmacy's active medicines, shows stock, selects by click and by keyboard", async () => {
    await asAdmin();
    const para = await makeMedicine("Paracetamol");
    const parabolic = await makeMedicine("Paradol");
    await makeMedicine("Amoxicillin");
    await db.medicine.update({ where: { id: parabolic.id }, data: { isActive: false } });
    const onSelect = vi.fn();
    render(<MedicinePicker onSelect={onSelect} />);
    const user = userEvent.setup();
    const input = screen.getByTestId("medicine-picker-input");
    await user.type(input, "p");
    expect(screen.getByText(/at least 2 letters/i)).toBeTruthy();
    await user.type(input, "ara");
    const opt = await screen.findByTestId(`picker-option-${para.id}`);
    expect(opt.textContent).toContain("in stock");
    expect(screen.queryByTestId(`picker-option-${parabolic.id}`)).toBeNull(); // inactive medicines never appear
    expect(screen.queryByText(/Amoxicillin/)).toBeNull();
    await user.click(opt);
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: para.id, name: para.name }));
    expect((input as HTMLInputElement).value).toBe(""); // ready for the next one
    await user.type(input, "Parac");
    await screen.findByTestId(`picker-option-${para.id}`);
    await user.keyboard("{ArrowDown}{Enter}");
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("says so when nothing matches, and never shows another pharmacy's medicines", async () => {
    const pb = await makePharmacy("PB");
    const foreign = await makeMedicine("ForeignOnlyMed", pb.id);
    await asAdmin();
    await makeMedicine("OwnMedicine");
    render(<MedicinePicker onSelect={vi.fn()} />);
    const user = userEvent.setup();
    await user.type(screen.getByTestId("medicine-picker-input"), "ForeignOnly");
    expect((await screen.findByText(/No active medicine matches/)).textContent).toContain("ForeignOnly");
    expect(screen.queryByTestId(`picker-option-${foreign.id}`)).toBeNull();
    await user.clear(screen.getByTestId("medicine-picker-input"));
    await user.type(screen.getByTestId("medicine-picker-input"), "zzzz-nothing");
    expect((await screen.findByText(/zzzz-nothing/)).textContent).toContain("No active medicine matches");
  });

  it("shows a clear message when the search fails, and recovers on the next keystroke", async () => {
    await asAdmin();
    await makeMedicine("Cetirizine");
    let fail = true;
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", (...a: Parameters<typeof fetch>) => (fail ? Promise.resolve(new Response(JSON.stringify({ error: "Search is down" }), { status: 500 })) : real(...a)));
    render(<MedicinePicker onSelect={vi.fn()} />);
    const user = userEvent.setup();
    await user.type(screen.getByTestId("medicine-picker-input"), "Cetir");
    expect((await screen.findByRole("alert")).textContent).toContain("Search is down");
    fail = false;
    await user.type(screen.getByTestId("medicine-picker-input"), "i");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(await screen.findByText(/Cetirizine/)).toBeTruthy();
  });

  it("a slow older answer never replaces a newer search", async () => {
    await asAdmin();
    const a = await makeMedicine("Alphamed");
    await makeMedicine("Betamed");
    const real = globalThis.fetch;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await real(input, init);
      if (String(input).includes("q=Alph")) await new Promise((r) => setTimeout(r, 700)); // the first search is slow
      return res;
    });
    render(<MedicinePicker onSelect={vi.fn()} />);
    const user = userEvent.setup();
    await user.type(screen.getByTestId("medicine-picker-input"), "Alph");
    await user.clear(screen.getByTestId("medicine-picker-input"));
    await user.type(screen.getByTestId("medicine-picker-input"), "Betam");
    expect(await screen.findByText(/Betamed/)).toBeTruthy();
    await new Promise((r) => setTimeout(r, 900));
    expect(screen.queryByTestId(`picker-option-${a.id}`)).toBeNull();
  });
});

describe("amendment dialog: add a missing medicine (the main workflow)", () => {
  it("add -> review impact -> confirm: invoice, stock and audit all follow", async () => {
    await asAdmin();
    const { sup, p } = await base();
    const before = await items(p.id);
    const missing = await makeMedicine("MissingOne");
    const { user, onDone } = await open(p.id);
    expect(screen.getByTestId("amend-edit").textContent).toContain("V-UI-1");

    await addMedicine(user, missing, { batch: "MISS-1", qty: "6", buy: "20", sell: "25" }); // +120
    expect(screen.getByTestId("amend-summary").textContent).toContain("1 to add");
    await review(user);

    // the preview shows the numbers the server will apply
    expect(rowText("impact-row-total")).toMatch(/200\.00.*320\.00.*\+120\.00/);
    expect(rowText("impact-row-due")).toMatch(/200\.00.*320\.00/);
    expect(rowText("impact-row-paid")).toContain("0.00");
    expect(screen.getByTestId("impact-added").textContent).toContain(missing.name);
    expect(screen.getByTestId("impact-stock").textContent).toMatch(/MISS-1.*new batch/);
    expect(screen.getByTestId("impact-supplier").textContent).toContain("200.00");
    expect(screen.getByTestId("impact-unchanged").textContent).toContain("2 lines not changed");
    // nothing has been saved yet
    expect(await items(p.id)).toHaveLength(2);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(0);

    await user.type(screen.getByTestId("amend-reason"), "Two items were missed when entering the bill");
    await user.click(screen.getByTestId("amend-confirm"));
    await screen.findByTestId("amend-done");

    const after = await items(p.id);
    expect(after).toHaveLength(3);
    expect(after.slice(0, 2).map((i) => i.id)).toEqual(before.map((i) => i.id));
    expect(after[2]).toMatchObject({ medicineId: missing.id, quantity: 6, amount: 120 });
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: missing.id } })).quantity).toBe(6);
    expect((await db.supplier.findUniqueOrThrow({ where: { id: sup!.id } })).dueAmount).toBe(320);
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "PURCHASE_AMENDED" } });
    expect(audit.reason).toBe("Two items were missed when entering the bill");
    expect(executes()).toHaveLength(1);
    await user.click(screen.getByTestId("amend-done-close"));
    expect(onDone).toHaveBeenCalledWith(expect.stringContaining("amended"));
  });

  it("joining an existing batch by tapping it fills the batch and expiry, and the merge is explained", async () => {
    await asAdmin();
    const { a, p } = await base();
    const { user } = await open(p.id);
    await user.type(screen.getByTestId("medicine-picker-input"), a.name.slice(0, 6));
    await user.click(await screen.findByTestId(`picker-option-${a.id}`));
    await user.click(await screen.findByRole("button", { name: new RegExp(`UA-${a.id}`) }));
    expect((screen.getByLabelText(`Batch number for new line ${a.name}`) as HTMLInputElement).value).toBe(`UA-${a.id}`);
    expect((screen.getByLabelText(`Expiry date for new line ${a.name}`) as HTMLInputElement).value).toBe("2028-12-31");
    await user.type(screen.getByLabelText(`Quantity for new line ${a.name}`), "4");
    await user.clear(screen.getByLabelText(`Buying rate for new line ${a.name}`));
    await user.type(screen.getByLabelText(`Buying rate for new line ${a.name}`), "12");
    await review(user);
    expect(screen.getByTestId("impact-stock").textContent).toMatch(/Buying rate: batch keeps 10\.00; this line records 12\.00/);
    expect(screen.getByTestId("impact-warnings").textContent).toMatch(/stays 10/);
  });

  it("several additions together with an edit and a removal; only changed lines are sent", async () => {
    await asAdmin();
    const { a, b, p } = await base();
    const [ia, ib] = await items(p.id);
    const m1 = await makeMedicine("MultiOne");
    const m2 = await makeMedicine("MultiTwo");
    const { user } = await open(p.id);
    await addMedicine(user, m1, { batch: "M-1", qty: "3", buy: "10" });
    await addMedicine(user, m2, { batch: "M-2", qty: "4", buy: "5" });
    const qty = screen.getByLabelText(`Quantity for ${a.name}`) as HTMLInputElement;
    await user.clear(qty); await user.type(qty, "12");
    await user.click(screen.getByRole("button", { name: `Remove ${b.name}` }));
    expect(screen.getByTestId(`line-row-${ib.id}`).className).toContain("removedRow");
    await review(user);
    expect(previews()[0].body.edit).toEqual([{ purchaseItemId: ia.id, quantity: 12 }]);
    expect(previews()[0].body.remove).toEqual([ib.id]);
    expect(previews()[0].body.add).toHaveLength(2);
    expect(screen.getByTestId("impact-removed").textContent).toContain(b.name);
    expect(screen.getByTestId("impact-edited").textContent).toMatch(/Quantity: 10 → 12/);
    await user.type(screen.getByTestId("amend-reason"), "Corrections after the supplier statement");
    await user.click(screen.getByTestId("amend-confirm"));
    await screen.findByTestId("amend-done");
    const rows = await items(p.id);
    expect(rows.map((r) => r.id)).toContain(ia.id);
    expect(rows.map((r) => r.id)).not.toContain(ib.id);
    expect(rows).toHaveLength(3);
  });

  it("'Keep' restores a line marked for removal", async () => {
    await asAdmin();
    const { b, p } = await base();
    const { user } = await open(p.id);
    await user.click(screen.getByRole("button", { name: `Remove ${b.name}` }));
    expect(screen.getByTestId("amend-summary").textContent).toContain("1 to remove");
    await user.click(screen.getByRole("button", { name: `Keep ${b.name}` }));
    expect(screen.getByTestId("amend-summary").textContent).toBe("No changes yet");
    expect((screen.getByTestId("amend-review-btn") as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("validation, discard and protection against mistakes", () => {
  it("explains missing fields before any request is made", async () => {
    await asAdmin();
    const { p } = await base();
    const m = await makeMedicine("Incomplete");
    const { user } = await open(p.id);
    await user.type(screen.getByTestId("medicine-picker-input"), "Incomp");
    await user.click(await screen.findByTestId(`picker-option-${m.id}`));
    await user.click(screen.getByTestId("amend-review-btn"));
    const box = await screen.findByTestId("amend-errors");
    expect(box.textContent).toMatch(/batch number/);
    expect(box.textContent).toMatch(/expiry/);
    expect(box.textContent).toMatch(/quantity/);
    expect(previews()).toHaveLength(0);
  });

  it("an invoice cannot be emptied", async () => {
    await asAdmin();
    const { a, b, p } = await base();
    const { user } = await open(p.id);
    await user.click(screen.getByRole("button", { name: `Remove ${a.name}` }));
    await user.click(screen.getByRole("button", { name: `Remove ${b.name}` }));
    await user.click(screen.getByTestId("amend-review-btn"));
    expect((await screen.findByTestId("amend-errors")).textContent).toMatch(/at least one medicine line/);
    expect(previews()).toHaveLength(0);
  });

  it("closing with unsaved changes asks first; Keep editing returns, Discard closes", async () => {
    await asAdmin();
    const { b, p } = await base();
    const { user, onClose } = await open(p.id);
    await user.click(screen.getByRole("button", { name: `Remove ${b.name}` }));
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.getByTestId("discard-bar")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByTestId("discard-bar")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByTestId("discard-confirm"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(0);
  });

  it("'Back to edit' keeps what was typed and a new review gets a new idempotency key", async () => {
    await asAdmin();
    const { p } = await base();
    const m = await makeMedicine("BackEdit");
    const { user } = await open(p.id);
    await addMedicine(user, m, { batch: "BE-1", qty: "2", buy: "10" });
    await review(user);
    await user.click(screen.getByTestId("amend-back"));
    expect((screen.getByLabelText(`Batch number for new line ${m.name}`) as HTMLInputElement).value).toBe("BE-1");
    await review(user);
    expect(previews()).toHaveLength(2);
  });
});

describe("duplicate submission and transaction failures", () => {
  it("a double click sends one request and saves once", async () => {
    await asAdmin();
    const { p } = await base();
    const m = await makeMedicine("Twice");
    const { user } = await open(p.id);
    await addMedicine(user, m, { batch: "TW-1", qty: "5", buy: "10" });
    await review(user);
    await user.type(screen.getByTestId("amend-reason"), "Double click protection check");
    const btn = screen.getByTestId("amend-confirm");
    fireEvent.click(btn);
    fireEvent.click(btn);
    fireEvent.click(btn);
    await screen.findByTestId("amend-done");
    expect(executes()).toHaveLength(1);
    expect(await items(p.id)).toHaveLength(3);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(1);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: m.id } })).quantity).toBe(5);
  });

  it("when the answer is lost after the server saved, 'Try again' is safe: same key, saved once, user told", async () => {
    await asAdmin();
    const { p } = await base();
    const m = await makeMedicine("LostAnswer");
    log.length = 0;
    installFetch({ dropResponseOnce: (b) => b?.dryRun === false });
    const { user } = await open(p.id);
    await addMedicine(user, m, { batch: "LA-1", qty: "5", buy: "10" });
    await review(user);
    await user.type(screen.getByTestId("amend-reason"), "Connection drops after saving");
    await user.click(screen.getByTestId("amend-confirm"));
    const retry = await screen.findByTestId("amend-retry");
    expect(screen.getByTestId("amend-error").textContent).toMatch(/cannot tell whether/);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(1); // it did save
    await user.click(retry);
    await screen.findByTestId("amend-done");
    expect(screen.getByTestId("amend-done").textContent).toMatch(/already been saved earlier/);
    expect(executes()).toHaveLength(2);
    expect(executes()[1].body.idempotencyKey).toBe(executes()[0].body.idempotencyKey);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(1);
    expect(await items(p.id)).toHaveLength(3);
    expect((await db.medicineBatch.findFirstOrThrow({ where: { medicineId: m.id } })).quantity).toBe(5); // not doubled
  });

  it("if the invoice changed after the preview, nothing is saved, the screen reloads and says why", async () => {
    await asAdmin();
    const { p } = await base();
    const m = await makeMedicine("StaleUi");
    const { user } = await open(p.id);
    await addMedicine(user, m, { batch: "ST-1", qty: "5", buy: "10" });
    await review(user);
    await user.type(screen.getByTestId("amend-reason"), "Racing another change");
    const other = await newLine("OtherChange"); // someone else amends the same invoice first
    expect((await amendNow(p.id, { add: [other.line] })).res.status).toBe(200);
    await user.click(screen.getByTestId("amend-confirm"));
    expect((await screen.findByTestId("amend-notice")).textContent).toMatch(/changed since you opened it/);
    expect(screen.getByTestId("amend-edit")).toBeTruthy(); // back on the edit step, work kept
    expect((screen.getByLabelText(`Batch number for new line ${m.name}`) as HTMLInputElement).value).toBe("ST-1");
    expect(await items(p.id)).toHaveLength(3); // only the other change was applied
    expect(await db.medicineBatch.count({ where: { medicineId: m.id } })).toBe(0);
    // and the person can simply review again, with the refreshed invoice
    await review(user);
    expect(screen.getByTestId("impact-row-total").textContent).toMatch(/\d+\.\d\d.*\d+\.\d\d/);
  });

  it("a server refusal at confirm time (stock sold meanwhile) is shown plainly and nothing changes", async () => {
    await asAdmin();
    const { a, p } = await base();
    const { user } = await open(p.id);
    await user.click(screen.getByRole("button", { name: `Remove ${a.name}` }));
    await review(user);
    await db.medicineBatch.updateMany({ where: { medicineId: a.id }, data: { quantity: 2 } }); // sold in the meantime
    await user.type(screen.getByTestId("amend-reason"), "Remove a line that was entered twice");
    await user.click(screen.getByTestId("amend-confirm"));
    await screen.findByTestId("amend-notice"); // revision is stale because the batch changed -> reload message
    expect(await items(p.id)).toHaveLength(2);
    expect(await db.auditLog.count({ where: { action: "PURCHASE_AMENDED" } })).toBe(0);
  });

  it("requires a reason before confirming", async () => {
    await asAdmin();
    const { b, p } = await base();
    const { user } = await open(p.id);
    await user.click(screen.getByRole("button", { name: `Remove ${b.name}` }));
    await review(user);
    await user.click(screen.getByTestId("amend-confirm"));
    expect((await screen.findAllByRole("alert")).some((n) => /reason/i.test(n.textContent ?? ""))).toBe(true);
    expect(executes()).toHaveLength(0);
  });
});

describe("existing-line recalculation needs acknowledgement", () => {
  it("shows the changed existing lines and blocks confirm until acknowledged", async () => {
    await asAdmin();
    const { a, p } = await base({ terms: { discountAmount: 20 } });
    const m = await makeMedicine("Redistribute");
    const { user } = await open(p.id);
    await addMedicine(user, m, { batch: "RD-1", qty: "10", buy: "10" });
    await review(user);
    const recalc = screen.getByTestId("impact-recalc");
    expect(recalc.textContent).toContain(a.name);
    expect(recalc.textContent).toMatch(/you did not edit/);
    expect(rowText("impact-row-discount")).toContain("20.00");
    await user.type(screen.getByTestId("amend-reason"), "Third item missed on the bill");
    await user.click(screen.getByTestId("amend-confirm"));
    expect((await screen.findAllByRole("alert")).some((n) => /Tick the box/.test(n.textContent ?? ""))).toBe(true);
    expect(executes()).toHaveLength(0);
    await user.click(screen.getByTestId("ack-line-values"));
    await user.click(screen.getByTestId("amend-confirm"));
    await screen.findByTestId("amend-done");
    expect(executes()[0].body.acknowledgements).toEqual(["LINE_VALUES_CHANGED"]);
    const rows = await items(p.id);
    expect(rows.reduce((s, r) => s + r.discount, 0)).toBeCloseTo(20, 2);
  });
});

describe("cash purchases need the exact difference and the password", () => {
  const cashSetup = async () => {
    const u = await makeUser("ADMIN", testPharmacy.id, { passwordHash: await hashPassword(PW) });
    await loginAs(u);
    return base({ supplier: false, paid: 200 });
  };
  it("blocks a wrong or missing confirmation locally, a wrong password at the server, then saves", async () => {
    const { p } = await cashSetup();
    const m = await makeMedicine("CashUi");
    const { user } = await open(p.id);
    expect(screen.getByRole("note").textContent).toMatch(/confirm the exact cash difference/);
    await addMedicine(user, m, { batch: "CU-1", qty: "5", buy: "20" }); // +100
    await review(user);
    expect(screen.getByTestId("impact-cash").textContent).toMatch(/goes up.*100\.00.*additional cash/);
    expect((screen.getByTestId("amend-cash") as HTMLInputElement).value).toBe(""); // never pre-filled
    await user.type(screen.getByTestId("amend-reason"), "Missed an item on the cash bill");

    await user.click(screen.getByTestId("amend-confirm")); // nothing typed
    expect((await screen.findAllByRole("alert")).map((n) => n.textContent).join("|")).toMatch(/exact cash difference[\s\S]*password/);
    await user.type(screen.getByTestId("amend-cash"), "50");
    await user.type(screen.getByTestId("amend-password"), "anything");
    await user.click(screen.getByTestId("amend-confirm")); // wrong amount
    expect((await screen.findAllByRole("alert")).some((n) => /not the amount of this change/.test(n.textContent ?? ""))).toBe(true);
    expect(executes()).toHaveLength(0);

    await user.clear(screen.getByTestId("amend-cash"));
    await user.type(screen.getByTestId("amend-cash"), "100");
    await user.clear(screen.getByTestId("amend-password"));
    await user.type(screen.getByTestId("amend-password"), "wrong-pass-1");
    await user.click(screen.getByTestId("amend-confirm")); // wrong password -> server refuses
    await waitFor(() => expect(screen.getAllByRole("alert").some((n) => /Password is not correct/.test(n.textContent ?? ""))).toBe(true));
    expect((screen.getByTestId("amend-password") as HTMLInputElement).value).toBe(""); // not kept
    expect(await items(p.id)).toHaveLength(2);

    await user.type(screen.getByTestId("amend-password"), PW);
    await user.click(screen.getByTestId("amend-confirm"));
    await screen.findByTestId("amend-done");
    const row = await db.purchase.findUniqueOrThrow({ where: { id: p.id } });
    expect([row.totalAmount, row.paidAmount]).toEqual([300, 300]);
    expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(PW);
    // the password never appears in anything the screen logged other than the one request body that carried it
    expect(log.filter((l) => JSON.stringify(l.body ?? {}).includes(PW))).toHaveLength(1);
  });
});

describe("blocked purchases and supplier advance", () => {
  it("explains why a purchase with a return cannot be amended", async () => {
    await asAdmin();
    const { a, p } = await base();
    const batch = await db.medicineBatch.findFirstOrThrow({ where: { medicineId: a.id } });
    expect((await call(purchaseReturns.POST, { body: { purchaseId: p.id, reason: "Damaged", items: [{ medicineId: a.id, batchId: batch.id, quantity: 1 }] } })).status).toBeLessThan(300);
    render(<PurchaseAmendModal purchaseId={p.id} onClose={vi.fn()} onDone={vi.fn()} />);
    const box = await screen.findByTestId("amend-blocked");
    expect(within(box).getByTestId("blocker-PURCHASE_HAS_RETURNS").textContent).toMatch(/purchase returns/);
  });

  it("explains a locked VAT period", async () => {
    await asAdmin();
    const { p } = await base();
    await db.pharmacy.update({ where: { id: testPharmacy.id }, data: { vatLockedThrough: new Date("2026-10-31T00:00:00Z") } });
    render(<PurchaseAmendModal purchaseId={p.id} onClose={vi.fn()} onDone={vi.fn()} />);
    expect((await screen.findByTestId("blocker-VAT_PERIOD_LOCKED")).textContent).toMatch(/2026-10-31/);
  });

  it("warns about an unapplied supplier advance and shows the server's refusal when the total would rise", async () => {
    await asAdmin();
    const { sup, p } = await base({ paid: 200 });
    expect((await call(supplierPayments.POST, { params: { id: String(sup!.id) }, body: { amount: 500, paidDate: "2026-10-05", method: "CASH", idempotencyKey: key() } })).status).toBeLessThan(300);
    const m = await makeMedicine("AdvanceUi");
    const { user } = await open(p.id);
    expect(screen.getByTestId("advance-note").textContent).toMatch(/never uses a supplier advance/);
    await addMedicine(user, m, { batch: "AD-1", qty: "5", buy: "20" });
    await user.click(screen.getByTestId("amend-review-btn"));
    expect((await screen.findByTestId("amend-error")).textContent).toMatch(/advance/i);
    expect(screen.queryByTestId("amend-review")).toBeNull(); // cannot proceed to confirmation
    expect(await items(p.id)).toHaveLength(2);
  });

  it("an expired subscription is explained", async () => {
    await asAdmin();
    const { p } = await base();
    const m = await makeMedicine("ExpiredUi");
    const { user } = await open(p.id);
    await addMedicine(user, m, { batch: "EX-1", qty: "5", buy: "20" });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "POST") return new Response(JSON.stringify({ error: "Your subscription has expired. Existing records can still be viewed.", code: "SUBSCRIPTION_EXPIRED" }), { status: 402 });
      return fetch(input, init);
    });
    await user.click(screen.getByTestId("amend-review-btn"));
    expect((await screen.findByTestId("amend-error")).textContent).toMatch(/subscription has expired/);
  });
});

describe("where the feature is offered", () => {
  const purchaseProp = { id: 1, invoiceNo: "V-1", notes: "", creditDueDate: null, vatAmount: 0, totalAmount: 100, items: [] };
  it("the Edit purchase dialog offers it to a Pharmacy Admin and opens the amendment dialog", async () => {
    const { p } = await (async () => { await asAdmin(); return base(); })();
    render(<PurchaseEditModal purchase={{ ...purchaseProp, id: p.id } as never} onClose={vi.fn()} onSaved={vi.fn()} />);
    const btn = await screen.findByTestId("open-amend");
    await userEvent.setup().click(btn);
    expect(await screen.findByTestId("purchase-amend-modal")).toBeTruthy();
    expect(await screen.findByTestId("amend-edit")).toBeTruthy();
  });

  it("a cashier does not see the button (the API refuses them regardless)", async () => {
    const { p } = await (async () => { await asAdmin(); return base(); })();
    await asCashier();
    render(<PurchaseEditModal purchase={{ ...purchaseProp, id: p.id } as never} onClose={vi.fn()} onSaved={vi.fn()} />);
    await waitFor(() => expect(log.some((l) => l.path === "/api/auth/me")).toBe(true));
    await new Promise((r) => setTimeout(r, 150));
    expect(screen.queryByTestId("open-amend")).toBeNull();
    // and a cashier forcing the dialog open still gets nothing
    cleanup();
    render(<PurchaseAmendModal purchaseId={p.id} onClose={vi.fn()} onDone={vi.fn()} />);
    expect((await screen.findByTestId("amend-blocked")).textContent).toMatch(/Pharmacy Admin|forbidden|not allowed/i);
  });
});
