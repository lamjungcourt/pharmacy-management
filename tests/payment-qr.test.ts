// Pharmacy payment QR code: upload / replace / remove (admin only), strict image
// validation, permanent storage on the pharmacy record, tenant isolation, audit.
import { describe, expect, it } from "vitest";
import { deflateSync } from "node:zlib";
import { testDb as db, makePharmacy, testPharmacy } from "./db";
import { call, loginAs, makeUser } from "./helpers";
import { validateQrImage } from "@/lib/payment-qr";
import * as qrApi from "@/app/api/settings/payment-qr/route";
import * as settingsApi from "@/app/api/settings/route";

function crc32(buf: Buffer) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
/** A real (decodable) greyscale PNG of the given size. */
export function makePng(w: number, h: number, shade = 0) {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 0; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w + 1) + 1 + x] = ((x >> 3) + (y >> 3)) % 2 ? 255 : shade;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
/** Minimal JPEG header with an SOF0 frame of the given size (enough for validation). */
function jpegHeader(w: number, h: number) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "binary"), sof, Buffer.from([0xff, 0xd9])]);
}

async function upload(bytes: Buffer, name = "qr.png", type = "image/png") {
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(bytes)], { type }), name);
  const res = await qrApi.POST(new Request("http://localhost/api/settings/payment-qr", { method: "POST", body: form }));
  return { status: res.status, body: await res.json() };
}
const getQr = () => call(qrApi.GET);
const removeQr = () => call(qrApi.DELETE, { method: "DELETE" });

describe("payment QR", () => {
  it("admin uploads a QR: stored permanently on the pharmacy, returned to every user, audited", async () => {
    await loginAs(await makeUser("ADMIN"));
    expect((await getQr()).body).toEqual({ qr: null, updatedAt: null });
    const png = makePng(200, 200);
    const r = await upload(png);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.qr).toBe(`data:image/png;base64,${png.toString("base64")}`);
    const row = await db.pharmacy.findUniqueOrThrow({ where: { id: testPharmacy.id } });
    expect(row.paymentQr).toBe(r.body.qr);
    expect(row.paymentQrUpdatedAt).toBeInstanceOf(Date);
    // A cashier (prints bills) can read it.
    await loginAs(await makeUser("CASHIER"));
    expect((await getQr()).body.qr).toBe(r.body.qr);
    const a = await db.auditLog.findMany({ where: { action: { startsWith: "PAYMENT_QR" } } });
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ action: "PAYMENT_QR_UPLOADED", category: "BUSINESS", entity: "Pharmacy" });
    expect(a[0].metadata).toMatchObject({ type: "image/png", width: 200, height: 200 });
  });

  it("replace and remove; saving the profile form never clears the QR", async () => {
    await loginAs(await makeUser("ADMIN"));
    await upload(makePng(200, 200));
    const second = await upload(makePng(300, 300, 40), "new.png");
    expect(second.status).toBe(200);
    expect(second.body.replaced).toBe(true);
    expect((await getQr()).body.qr).toBe(second.body.qr);
    const profile = (await call(settingsApi.GET)).body;
    expect(profile.paymentQr).toBeUndefined(); // not part of the profile payload
    const put = await call(settingsApi.PUT, { method: "PUT", body: { ...profile, name: "Renamed Pharmacy" } });
    expect(put.status).toBe(200);
    expect((await getQr()).body.qr).toBe(second.body.qr);
    expect((await removeQr()).status).toBe(200);
    expect((await getQr()).body.qr).toBeNull();
    expect((await removeQr()).status).toBe(200); // removing again is harmless
    const actions = (await db.auditLog.findMany({ where: { action: { startsWith: "PAYMENT_QR" } }, orderBy: { id: "asc" } })).map((x) => x.action);
    expect(actions).toEqual(["PAYMENT_QR_UPLOADED", "PAYMENT_QR_REPLACED", "PAYMENT_QR_REMOVED"]);
  });

  it("only a Pharmacy Admin can upload, replace or remove", async () => {
    await loginAs(await makeUser("ADMIN"));
    await upload(makePng(200, 200));
    const before = (await getQr()).body.qr;
    await loginAs(await makeUser("CASHIER"));
    expect((await upload(makePng(220, 220))).status).toBe(403);
    expect((await removeQr()).status).toBe(403);
    expect((await getQr()).body.qr).toBe(before);
    await loginAs(await makeUser("SUPER_ADMIN"));
    expect((await upload(makePng(220, 220))).status).toBe(403);
  });

  it("rejects anything that is not a real PNG/JPEG/WebP of sensible size, by content not by name", async () => {
    await loginAs(await makeUser("ADMIN"));
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><rect width="200" height="200"/></svg>');
    const gif = Buffer.concat([Buffer.from("GIF89a"), Buffer.alloc(200)]);
    const cases: [Buffer, string, string, RegExp][] = [
      [Buffer.from("this is not an image at all"), "qr.png", "image/png", /PNG, JPEG or WebP/],
      [svg, "qr.svg", "image/svg+xml", /PNG, JPEG or WebP/],
      [svg, "qr.png", "image/png", /PNG, JPEG or WebP/],
      [gif, "qr.gif", "image/gif", /PNG, JPEG or WebP/],
      [Buffer.from("%PDF-1.4 fake"), "qr.pdf", "application/pdf", /PNG, JPEG or WebP/],
      [makePng(20, 20), "tiny.png", "image/png", /too small/],
      [Buffer.alloc(0), "empty.png", "image/png", /Choose a QR image/],
      [Buffer.concat([makePng(200, 200), Buffer.alloc(2 * 1024 * 1024)]), "huge.png", "image/png", /too large/],
    ];
    for (const [bytes, name, type, msg] of cases) {
      const r = await upload(bytes, name, type);
      expect(r.status, name).toBe(400);
      expect(r.body.error, name).toMatch(msg);
    }
    // A real PNG named .jpg is stored as what it really is.
    const ok = await upload(makePng(128, 128), "qr.jpg", "image/jpeg");
    expect(ok.status).toBe(201);
    expect(ok.body.qr.startsWith("data:image/png;base64,")).toBe(true);
    expect(validateQrImage(jpegHeader(400, 300))).toMatchObject({ kind: "jpeg", width: 400, height: 300 });
    // Not multipart -> refused without reading.
    const json = await call(qrApi.POST, { body: { file: "data:image/png;base64,AAAA" } });
    expect(json.status).toBe(415);
  });

  it("the database refuses non-image content even if written directly", async () => {
    await expect(db.pharmacy.update({ where: { id: testPharmacy.id }, data: { paymentQr: "javascript:alert(1)" } })).rejects.toThrow();
    await expect(db.pharmacy.update({ where: { id: testPharmacy.id }, data: { paymentQr: "data:image/svg+xml;base64,PHN2Zz4=" } })).rejects.toThrow();
  });

  it("each pharmacy has its own QR", async () => {
    await loginAs(await makeUser("ADMIN"));
    const a = await upload(makePng(200, 200));
    const pb = await makePharmacy("PH-B");
    await loginAs(await makeUser("ADMIN", pb.id));
    expect((await getQr()).body.qr).toBeNull();
    const b = await upload(makePng(256, 256, 80));
    expect(b.body.qr).not.toBe(a.body.qr);
    await loginAs(await makeUser("ADMIN"));
    expect((await getQr()).body.qr).toBe(a.body.qr);
  });
});
