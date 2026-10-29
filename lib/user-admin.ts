// Account management shared by the pharmacy Users page and the Super Admin console.
// Every change runs in one transaction together with its audit record. Changes that
// affect access (password reset, role/permission change, deactivation) raise the
// user's tokenVersion, which ends all of that user's sessions immediately.
import type { Prisma } from "@prisma/client";
import { hashPassword } from "./auth";
import { httpError } from "./api-error";
import { audit, type AuditActor } from "./audit";
import { assertNewPassword, temporaryPassword } from "./password";
import { sanitizePermissions } from "./permissions";

type Tx = Prisma.TransactionClient;
type Actor = NonNullable<AuditActor> & { pharmacyId: number | null };

export const USER_PUBLIC_SELECT = {
  id: true,
  name: true,
  username: true,
  role: true,
  pharmacyId: true,
  isProtected: true,
  isActive: true,
  mustChangePassword: true,
  lastLoginAt: true,
  passwordChangedAt: true,
  permissions: true,
  createdAt: true,
} satisfies Prisma.UserSelect;

const category = (actor: Actor) => (actor.role === "SUPER_ADMIN" ? "PLATFORM" : "SECURITY") as "PLATFORM" | "SECURITY";

export function normalizeUsername(u: unknown): string {
  const s = String(u ?? "").trim().toLowerCase();
  if (!/^[a-z0-9._-]{3,40}$/.test(s)) throw httpError(400, "Username must be 3–40 characters: letters, numbers, dot, dash or underscore");
  return s;
}

/** Create an account. The person must choose their own password at first sign-in. */
export async function createUserAccount(
  tx: Tx,
  actor: Actor,
  input: { pharmacyId: number | null; name: unknown; username: unknown; password?: unknown; role: "SUPER_ADMIN" | "PHARMACY_ADMIN" | "CASHIER"; isProtected?: boolean; permissions?: unknown },
  request?: Request
) {
  const name = String(input.name ?? "").trim();
  if (!name) throw httpError(400, "Name is required");
  const username = normalizeUsername(input.username);
  const generated = input.password === undefined || input.password === null || input.password === "";
  const password = generated ? temporaryPassword() : assertNewPassword(input.password);
  if ((input.role === "SUPER_ADMIN") !== (input.pharmacyId == null)) throw httpError(400, "Invalid role for this account");
  const created = await tx.user.create({
    data: {
      pharmacyId: input.pharmacyId,
      name,
      username,
      passwordHash: await hashPassword(password),
      role: input.role,
      isProtected: !!input.isProtected,
      mustChangePassword: true,
      permissions: input.role === "CASHIER" && input.permissions !== undefined ? (sanitizePermissions(input.permissions) as Prisma.InputJsonValue) : undefined,
    },
    select: USER_PUBLIC_SELECT,
  });
  await audit(tx, {
    pharmacyId: input.pharmacyId, actor, category: category(actor), action: "USER_CREATED", entity: "User", entityId: created.id,
    metadata: { username, role: input.role, protected: !!input.isProtected }, request,
  });
  return { user: created, temporaryPassword: generated ? password : undefined };
}

/**
 * Reset someone else's password: sets a temporary password (given, or generated and
 * returned once), forces a change at next sign-in and ends all their sessions.
 */
export async function resetUserPassword(tx: Tx, actor: Actor, targetId: number, input: { password?: unknown }, request?: Request) {
  if (targetId === actor.id) throw httpError(400, "Use “Change my password” for your own account");
  const generated = input.password === undefined || input.password === null || input.password === "";
  const password = generated ? temporaryPassword() : assertNewPassword(input.password);
  const u = await tx.user.update({
    where: { id: targetId },
    data: { passwordHash: await hashPassword(password), mustChangePassword: true, passwordChangedAt: new Date(), tokenVersion: { increment: 1 } },
    select: USER_PUBLIC_SELECT,
  });
  await audit(tx, { pharmacyId: u.pharmacyId, actor, category: category(actor), action: "PASSWORD_RESET", entity: "User", entityId: u.id, metadata: { username: u.username }, request });
  return { user: u, temporaryPassword: generated ? password : undefined };
}

/** Make the user choose a new password at next sign-in (current sessions end now). */
export async function forcePasswordChange(tx: Tx, actor: Actor, targetId: number, request?: Request) {
  if (targetId === actor.id) throw httpError(400, "Use “Change my password” for your own account");
  const u = await tx.user.update({ where: { id: targetId }, data: { mustChangePassword: true, tokenVersion: { increment: 1 } }, select: USER_PUBLIC_SELECT });
  await audit(tx, { pharmacyId: u.pharmacyId, actor, category: category(actor), action: "PASSWORD_CHANGE_FORCED", entity: "User", entityId: u.id, metadata: { username: u.username }, request });
  return u;
}

/** Activate / deactivate. Deactivation ends sessions and blocks sign-in; nothing is deleted. */
export async function setUserActive(tx: Tx, actor: Actor, targetId: number, active: boolean, reason: string | null, request?: Request) {
  if (targetId === actor.id && !active) throw httpError(400, "You cannot deactivate your own account");
  const target = await tx.user.findUnique({ where: { id: targetId }, select: { isProtected: true, role: true, isActive: true } });
  if (!target) throw httpError(404, "User not found");
  if (!active && target.isProtected && actor.role !== "SUPER_ADMIN") throw httpError(400, "The pharmacy's protected main admin cannot be deactivated");
  if (!active && target.role === "SUPER_ADMIN") {
    const others = await tx.user.count({ where: { role: "SUPER_ADMIN", isActive: true, id: { not: targetId } } });
    if (others === 0) throw httpError(400, "The last active Super Admin cannot be deactivated");
  }
  const u = await tx.user.update({
    where: { id: targetId },
    data: { isActive: active, ...(active ? {} : { tokenVersion: { increment: 1 } }) },
    select: USER_PUBLIC_SELECT,
  });
  await audit(tx, {
    pharmacyId: u.pharmacyId, actor, category: category(actor), action: active ? "USER_ACTIVATED" : "USER_DEACTIVATED", entity: "User", entityId: u.id,
    reason, metadata: { username: u.username }, request,
  });
  return u;
}

export function parseId(id: string): number {
  const n = Number(id);
  if (!Number.isInteger(n) || n <= 0) throw httpError(400, "Invalid id");
  return n;
}
