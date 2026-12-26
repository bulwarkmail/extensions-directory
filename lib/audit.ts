// Append-only record of what staff, authors and machines did. No route
// updates or deletes these rows.
import crypto from "crypto";
import { ownSecret } from "./auth/secrets";
import { db } from "./db/client";
import { auditLog } from "./db/schema";

export type ActorKind = "admin" | "author" | "token" | "oidc" | "agent" | "system" | "anonymous";

export interface Actor {
  kind: ActorKind;
  /** Author id, token id, the repository for OIDC, or the grant for an agent. */
  id?: string | null;
}

export const SYSTEM: Actor = { kind: "system" };

/** Hash of a client IP, keyed with IP_HASH_SALT (checked in lib/auth/secrets.ts); never stored in the clear. */
export function hashIp(ip: string | null | undefined): string | null {
  if (!ip) return null;
  return crypto.createHmac("sha256", ownSecret("IP_HASH_SALT")).update(ip.split(",")[0].trim()).digest("hex").slice(0, 32);
}

export function clientIp(request: Request): string | null {
  return request.headers.get("x-real-ip") || request.headers.get("x-forwarded-for")?.split(",")[0].trim() || null;
}

/** The audit_log row for an entry, for writers that insert it inside their own transaction. */
export function auditRow(
  actor: Actor,
  action: string,
  target: { kind: string; id: string } | null,
  details: Record<string, unknown> = {},
  request?: Request
): typeof auditLog.$inferInsert {
  return {
    actorKind: actor.kind,
    actorId: actor.id ?? null,
    action,
    targetKind: target?.kind ?? null,
    targetId: target?.id ?? null,
    details,
    ipHash: request ? hashIp(clientIp(request)) : null,
  };
}

export async function audit(
  actor: Actor,
  action: string,
  target: { kind: string; id: string } | null,
  details: Record<string, unknown> = {},
  request?: Request
): Promise<void> {
  await db.insert(auditLog).values(auditRow(actor, action, target, details, request));
}
