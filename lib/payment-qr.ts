// Pharmacy payment QR code: strict validation of the uploaded image.
// The file type is decided from the file's own bytes (never from its name or the
// browser's claimed type). Only PNG, JPEG and WebP are accepted — no SVG (can carry
// script), no GIF/animated content. The image is stored as a data URL on the pharmacy
// record (same permanent storage as the logo), so it survives restarts and backups.
import { httpError } from "@/lib/api-error";

export const QR_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
export const QR_MIN_SIDE = 64;
export const QR_MAX_SIDE = 5000;

type Kind = "png" | "jpeg" | "webp";
export type QrImage = { kind: Kind; mime: string; width: number; height: number; bytes: number; dataUrl: string };

function pngSize(b: Buffer) {
  const sig = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (b.length < 33 || !sig.every((v, i) => b[i] === v) || b.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

function jpegSize(b: Buffer) {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8 || b[2] !== 0xff) return null;
  let i = 2;
  while (i + 9 < b.length) {
    if (b[i] !== 0xff) return null;
    const marker = b[i + 1];
    if (marker === 0xd9 || marker === 0xda) return null; // end / start of scan before a frame header
    const len = b.readUInt16BE(i + 2);
    // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
    }
    i += 2 + len;
  }
  return null;
}

function webpSize(b: Buffer) {
  if (b.length < 30 || b.toString("ascii", 0, 4) !== "RIFF" || b.toString("ascii", 8, 12) !== "WEBP") return null;
  const chunk = b.toString("ascii", 12, 16);
  if (chunk === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
  if (chunk === "VP8 ") return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
  if (chunk === "VP8L") {
    const bits = b.readUInt32LE(21);
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
  }
  return null;
}

/** Validate an uploaded QR image; throws a 400 with a plain message when it is not acceptable. */
export function validateQrImage(buf: Buffer): QrImage {
  if (!buf || buf.length === 0) throw httpError(400, "Choose a QR image to upload");
  if (buf.length > QR_MAX_BYTES) throw httpError(400, "The QR image is too large (maximum 2 MB)");
  const checks: [Kind, string, (b: Buffer) => { width: number; height: number } | null][] = [
    ["png", "image/png", pngSize],
    ["jpeg", "image/jpeg", jpegSize],
    ["webp", "image/webp", webpSize],
  ];
  for (const [kind, mime, size] of checks) {
    const d = size(buf);
    if (!d) continue;
    if (!Number.isFinite(d.width) || !Number.isFinite(d.height) || d.width < QR_MIN_SIDE || d.height < QR_MIN_SIDE) {
      throw httpError(400, `The QR image is too small to scan (at least ${QR_MIN_SIDE}×${QR_MIN_SIDE} pixels)`);
    }
    if (d.width > QR_MAX_SIDE || d.height > QR_MAX_SIDE) throw httpError(400, `The QR image is too large (at most ${QR_MAX_SIDE}×${QR_MAX_SIDE} pixels)`);
    return { kind, mime, width: d.width, height: d.height, bytes: buf.length, dataUrl: `data:${mime};base64,${buf.toString("base64")}` };
  }
  throw httpError(400, "The QR code must be a PNG, JPEG or WebP image");
}
