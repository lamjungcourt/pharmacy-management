// Audit trail. Call INSIDE the transaction of the action being recorded, so a rolled-back
// action leaves no audit row and a recorded action always has one. Rows are append-only
// (database trigger rejects UPDATE and DELETE).
import type { Prisma, PrismaClient } from "@prisma/client";
import { trustedClientIp } from "./client-ip";

type Client = PrismaClient | Prisma.TransactionClient;

export type AuditActor = { id: number; username: string; role: "SUPER_ADMIN" | "PHARMACY_ADMIN" | "CASHIER" } | null;

export type AuditEntry = {
  pharmacyId: number | null;
  actor: AuditActor;
  category: "SECURITY" | "PLATFORM" | "BUSINESS";
  action: string;
  entity: string;
  entityId?: string | number | null;
  reason?: string | null;
  metadata?: Prisma.InputJsonValue;
  request?: Request | null;
};

function requestInfo(req?: Request | null) {
  if (!req) return { ip: null, userAgent: null };
  // Behind a trusted proxy (LOGIN_TRUSTED_PROXY_HOPS) record the address it reports;
  // otherwise unchanged: the first X-Forwarded-For entry (as claimed by the client).
  const fwd = req.headers.get("x-forwarded-for");
  const ip = trustedClientIp(req) || (fwd ? fwd.split(",")[0].trim() : req.headers.get("x-real-ip")) || null;
  const ua = req.headers.get("user-agent");
  return { ip: ip?.slice(0, 100) ?? null, userAgent: ua ? ua.slice(0, 300) : null };
}

export async function audit(client: Client, e: AuditEntry) {
  const { ip, userAgent } = requestInfo(e.request);
  await client.auditLog.create({
    data: {
      pharmacyId: e.pharmacyId,
      actorUserId: e.actor?.id ?? null,
      actorUsername: e.actor?.username ?? null,
      actorRole: e.actor?.role ?? null,
      category: e.category,
      action: e.action,
      entity: e.entity,
      entityId: e.entityId == null ? null : String(e.entityId),
      reason: e.reason ?? null,
      metadata: e.metadata,
      ip,
      userAgent,
    },
  });
}
