// Signs the release v2 statement of every servable version with the hybrid
// online key (scripts/resign-hybrid.ts). Versions published before the
// directory had a hybrid key have only the Ed25519 signature; a webmail held
// to post-quantum signatures can't install them until this has run.
//
// Only what the bundle download serves is signed (servableVersions): never a
// rejected or pending version, never one of a suspended extension. The v2
// statement is the signed v1 statement plus the algorithm, so it says what
// was reviewed. The v1 statement counts only when its Ed25519 signature
// verifies under a key of the directory's and it names this row's
// extension, version and bundle; anything else is listed and left alone.
//
// Each version is written in its own transaction together with its audit
// entry, so a run that stops half-way leaves every version either signed and
// recorded or untouched, and running it again signs the rest. Without
// `write` it only reports what it would sign and changes nothing.
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { auditLog, extensionVersions, signingKeys, type extensions } from "@/lib/db/schema";
import { auditRow, SYSTEM } from "@/lib/audit";
import { servableVersions } from "@/lib/bundle-response";
import { onlineSigner, STATEMENT_TYPE, verify } from "./index";
import { RELEASE_CONTEXT, releaseStatementV2, type HybridSigner } from "./hybrid";

export interface ResignResult {
  /** `slug@version` of every version that gets (or would get) a new signature. */
  sign: string[];
  /** Versions already signed by this key over the same statement. */
  current: number;
  /** Servable versions without a valid signed v1 statement of their own: not signed. */
  noValidStatement: string[];
  written: boolean;
}

type Version = typeof extensionVersions.$inferSelect;
type Ext = typeof extensions.$inferSelect;

/** Ed25519 public keys by keyId: the imported keyrings' keys that aren't revoked, and the worker's own. */
function ed25519Keys(): Map<string, string> {
  const keys = new Map<string, string>();
  for (const k of db.select().from(signingKeys).all()) if (k.alg === "ed25519" && k.status !== "revoked") keys.set(k.keyId, k.publicKey);
  try {
    const own = onlineSigner();
    if (own) keys.set(own.keyId, own.publicKey);
  } catch {
    // No usable Ed25519 key in this process: the keyring's keys still count.
  }
  return keys;
}

/**
 * The v2 statement for a version: its signed v1 statement plus the algorithm,
 * or null when that statement's signature doesn't verify, it isn't release v1,
 * or it names another extension, version or bundle than the row.
 */
export function statementV2For(v: Version, e: Ext, keys: Map<string, string>): string | null {
  if (!v.signedStatement || !v.signature || !v.signingKeyId) return null;
  const publicKey = keys.get(v.signingKeyId);
  if (!publicKey || !verify(publicKey, v.signedStatement, v.signature)) return null;
  let v1: Record<string, unknown>;
  try {
    v1 = JSON.parse(v.signedStatement);
  } catch {
    return null;
  }
  if (!v1 || typeof v1 !== "object" || v1._type !== STATEMENT_TYPE) return null;
  const bundle = v1.bundle as { sha256?: unknown; size?: unknown } | undefined;
  if (v1.slug !== e.slug || v1.version !== v.version || v1.kind !== e.type || bundle?.sha256 !== v.bundleSha256 || bundle?.size !== v.bundleSize) return null;
  const { _type, ...released } = v1;
  void _type;
  return releaseStatementV2(released as Parameters<typeof releaseStatementV2>[0]);
}

export async function resignHybrid(signer: HybridSigner, opts: { write: boolean }): Promise<ResignResult> {
  const planned: { id: string; slug: string; version: string; statement: string }[] = [];
  const noValidStatement: string[] = [];
  const keys = ed25519Keys();
  let current = 0;
  for (const { v, e } of servableVersions()) {
    const label = `${e.slug}@${v.version}`;
    const statement = statementV2For(v, e, keys);
    if (!statement) {
      noValidStatement.push(label);
      continue;
    }
    if (v.hybridSigningKeyId === signer.keyId && v.hybridSignature && v.hybridSignedStatement === statement) {
      current++;
      continue;
    }
    planned.push({ id: v.id, slug: e.slug, version: v.version, statement });
  }
  if (opts.write) {
    const sqlite = db.$client;
    for (const p of planned) {
      const signature = await signer.sign(p.statement, RELEASE_CONTEXT);
      sqlite.transaction(() => {
        db.update(extensionVersions)
          .set({ hybridSignature: signature, hybridSigningKeyId: signer.keyId, hybridSignedStatement: p.statement })
          .where(eq(extensionVersions.id, p.id)).run();
        db.insert(auditLog).values(auditRow(SYSTEM, "version.sign_hybrid", { kind: "version", id: p.id }, { slug: p.slug, version: p.version, keyId: signer.keyId })).run();
      })();
    }
  }
  return { sign: planned.map((p) => `${p.slug}@${p.version}`), current, noValidStatement, written: opts.write };
}
