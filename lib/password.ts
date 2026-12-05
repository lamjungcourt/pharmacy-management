import { randomInt } from "node:crypto";
import { httpError } from "./api-error";

export const MIN_PASSWORD_LENGTH = 8;

/** Rules for any NEW password (existing passwords keep working). */
export function assertNewPassword(pw: unknown, opts: { current?: string } = {}): string {
  if (typeof pw !== "string" || !pw) throw httpError(400, "Enter a new password");
  if (pw.length < MIN_PASSWORD_LENGTH) throw httpError(400, `The password must be at least ${MIN_PASSWORD_LENGTH} characters`);
  if (pw.length > 200) throw httpError(400, "The password is too long");
  if (/^\s|\s$/.test(pw)) throw httpError(400, "The password cannot start or end with a space");
  if (opts.current !== undefined && pw === opts.current) throw httpError(400, "The new password must be different from the current one");
  return pw;
}

/** A readable one-time password for resets (the user must change it at next sign-in). */
export function temporaryPassword(): string {
  const words = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < 10; i++) out += words[randomInt(words.length)];
  return out;
}
