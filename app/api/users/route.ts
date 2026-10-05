import { NextResponse } from "next/server";
import { db } from "@/lib/prisma";
import { hashPassword } from "@/lib/auth";
import { requireAdminContext } from "@/lib/authz";
import { apiError } from "@/lib/api-error";
import { defaultUserPermissions, resolvePermissions, sanitizePermissions } from "@/lib/permissions";

export async function GET() {
  try {
    // DB-fresh admin check (not the stale login-JWT role) — see middleware.ts's comment.
    await requireAdminContext();
    const users = await db.user.findMany({
      select: { id: true, name: true, username: true, role: true, permissions: true, createdAt: true },
      orderBy: { id: "asc" },
    });
    // Return the EFFECTIVE permissions (admins = everything, never-customised users = the default preset).
    return NextResponse.json(
      users.map(({ permissions, ...u }: any) => ({ ...u, permissions: resolvePermissions(u.role, permissions) }))
    );
  } catch (e) {
    return apiError(e);
  }
}

export async function POST(req: Request) {
  try {
    await requireAdminContext();
    const b = await req.json();
    if (!b.name || !b.username || !b.password) {
      const e = new Error("Name, username and password are required") as Error & { status?: number };
      e.status = 400;
      throw e;
    }
    const permissions = b.permissions === undefined ? defaultUserPermissions() : sanitizePermissions(b.permissions);
    const user = await db.user.create({
      data: {
        name: b.name,
        username: String(b.username).trim().toLowerCase(),
        passwordHash: await hashPassword(b.password),
        role: b.role === "ADMIN" ? "ADMIN" : "CASHIER",
        // `Prisma.InputJsonObject` isn't used here because the Prisma namespace's exact shape depends
        // on the generated client (unavailable in some environments) — `any` is always valid for a
        // plain JSON object being written to a Json column either way.
        permissions: permissions as any,
        // Every new user must set their own password on first login (schema also defaults this to
        // true; set explicitly here too so it doesn't depend on the generated client picking it up).
        mustChangePassword: true,
      },
      select: { id: true, name: true, username: true, role: true, permissions: true },
    });
    return NextResponse.json(
      { ...user, permissions: resolvePermissions(user.role, user.permissions) },
      { status: 201 }
    );
  } catch (e) {
    return apiError(e);
  }
}
