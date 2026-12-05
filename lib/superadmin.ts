// Creating the first Super Admin (platform administrator), shared by `npm run db:seed`
// and `npm run platform:create-superadmin`.
//
// * Username / password come from SUPER_ADMIN_USERNAME / SUPER_ADMIN_PASSWORD. Outside
//   production the defaults superadmin / superadmin123 are used when they are not set.
// * In production a password is required: at least 12 characters, not the default.
// * The account must choose its own password at first sign-in, and creation (or a
//   recovery reset) is written to the audit log in the same transaction.
import type { PrismaClient } from "@prisma/client";
import { hashPassword } from "@/lib/auth";
import { audit } from "@/lib/audit";

export const DEV_SUPER_ADMIN = { username: "superadmin", password: "superadmin123" };

export type SuperAdminResult =
  | { outcome: "created"; username: string; password: string; usedDefault: boolean }
  | { outcome: "recovered"; username: string; password: string; usedDefault: boolean }
  | { outcome: "exists"; username: string };

export function superAdminCredentials(env: Record<string, string | undefined> = process.env) {
  const prod = env.NODE_ENV === "production";
  const username = (env.SUPER_ADMIN_USERNAME ?? (prod ? "" : DEV_SUPER_ADMIN.username)).trim().toLowerCase();
  const password = env.SUPER_ADMIN_PASSWORD ?? (prod ? "" : DEV_SUPER_ADMIN.password);
  if (!username || !password) throw new Error("Set SUPER_ADMIN_USERNAME and SUPER_ADMIN_PASSWORD (required in production)");
  if (prod && (password === DEV_SUPER_ADMIN.password || password.length < 12)) {
    throw new Error("In production SUPER_ADMIN_PASSWORD must be at least 12 characters and not the development default");
  }
  if (password.length < 8) throw new Error("SUPER_ADMIN_PASSWORD must be at least 8 characters");
  if (!/^[a-z0-9._-]{3,40}$/.test(username)) throw new Error("SUPER_ADMIN_USERNAME must be 3-40 characters: letters, digits, dot, dash or underscore");
  return { username, password, usedDefault: env.SUPER_ADMIN_PASSWORD === undefined };
}

/**
 * Create the Super Admin if it does not exist. With reset: re-activate it, set the
 * password again, force a new password at next sign-in and end its sessions.
 * `onlyIfNone`: do nothing when ANY active Super Admin already exists (used by the seed).
 */
export async function ensureSuperAdmin(
  client: PrismaClient,
  opts: { reset?: boolean; onlyIfNone?: boolean; env?: Record<string, string | undefined>; via?: string } = {}
): Promise<SuperAdminResult> {
  if (opts.onlyIfNone) {
    const any = await client.user.findFirst({ where: { role: "SUPER_ADMIN", isActive: true }, select: { username: true } });
    if (any) return { outcome: "exists", username: any.username };
  }
  const { username, password, usedDefault } = superAdminCredentials(opts.env);
  const via = opts.via ?? "command line";
  const existing = await client.user.findUnique({ where: { username } });
  if (existing && existing.role !== "SUPER_ADMIN") {
    throw new Error(`The username "${username}" belongs to a pharmacy account; choose another SUPER_ADMIN_USERNAME`);
  }
  if (existing && !opts.reset) return { outcome: "exists", username };
  return client.$transaction(async (tx) => {
    if (existing) {
      await tx.user.update({
        where: { id: existing.id },
        data: { passwordHash: await hashPassword(password), mustChangePassword: true, isActive: true, tokenVersion: { increment: 1 }, passwordChangedAt: new Date() },
      });
      await audit(tx, { pharmacyId: null, actor: null, category: "PLATFORM", action: "SUPER_ADMIN_RECOVERED", entity: "User", entityId: existing.id, metadata: { username, via } });
      return { outcome: "recovered" as const, username, password, usedDefault };
    }
    const u = await tx.user.create({
      data: { pharmacyId: null, name: "Super Admin", username, passwordHash: await hashPassword(password), role: "SUPER_ADMIN", mustChangePassword: true },
    });
    await audit(tx, { pharmacyId: null, actor: null, category: "PLATFORM", action: "SUPER_ADMIN_CREATED", entity: "User", entityId: u.id, metadata: { username, via } });
    return { outcome: "created" as const, username, password, usedDefault };
  });
}
