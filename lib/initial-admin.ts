// Password of the first Pharmacy Admin ("admin") created by `npm run db:seed`.
// * Outside production the development default admin123 is used when not set.
// * In production ADMIN_INITIAL_PASSWORD is REQUIRED: at least 12 characters and not the
//   development default — a publicly known default password on an internet-facing
//   installation would let anyone sign in first and take the account.
// Either way the account must choose its own password at first sign-in.
export const DEV_ADMIN_PASSWORD = "admin123";

export function initialAdminPassword(env: Record<string, string | undefined> = process.env): { password: string; usedDefault: boolean } {
  const prod = env.NODE_ENV === "production";
  const pw = env.ADMIN_INITIAL_PASSWORD;
  if (pw === undefined || pw === "") {
    if (prod) throw new Error("In production set ADMIN_INITIAL_PASSWORD (at least 12 characters) before the first setup");
    return { password: DEV_ADMIN_PASSWORD, usedDefault: true };
  }
  if (prod && (pw === DEV_ADMIN_PASSWORD || pw.length < 12)) {
    throw new Error("In production ADMIN_INITIAL_PASSWORD must be at least 12 characters and not the development default");
  }
  if (pw.length < 8) throw new Error("ADMIN_INITIAL_PASSWORD must be at least 8 characters");
  return { password: pw, usedDefault: false };
}
