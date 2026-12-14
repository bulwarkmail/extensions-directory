// Signs the release v2 statement of every servable version with the hybrid
// online key (scripts/resign-hybrid.ts). Versions published before the
// directory had a hybrid key have only the Ed25519 signature; a webmail held
// to post-quantum signatures can't install them until this has run.
//
// Only what the bundle download serves is signed (servableVersions): never a
// rejected or pending version, never one of a suspended extension. The v2
// statement is the signed v1 statement plus the algorithm, so it says what
// was reviewed; a version without a v1 statement is listed and left alone.
//
// Each version is written in its own transaction together with its audit
// entry, so a run that stops half-way leaves every version either signed and
// recorded or untouched, and running it again signs the rest. Without
// `write` it only reports what it would sign and changes nothing.
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { auditLog, extensionVersions } from "@/lib/db/schema";
import { auditRow, SYSTEM } from "@/lib/audit";
import { servableVersions } from "@/lib/bundle-response";
import { STATEMENT_TYPE } from "./index";
import { RELEASE_CONTEXT, releaseStatementV2, type HybridSigner } from "./hybrid";

export interface ResignResult {
  /** `slug@version` of every version that gets (or would get) a new signature. */
  sign: string[];
  /** Versions already signed by this key over the same statement. */
  current: number;
  /** Servable versions with no readable signed v1 statement: not signed. */
  noStatement: string[];
  written: boolean;
}

/** The v2 statement for a version's signed v1 statement, or null when there is no readable one. */
export function statementV2From(signedStatement: string | null): string | null {
  if (!signedStatement) return null;
  let v1: Record<string, unknown>;
  try {
    v1 = JSON.parse(signedStatement);
  } catch {
    return null;
  }
  if (!v1 || typeof v1 !== "object" || v1._type !== STATEMENT_TYPE) return null;
  const { _type, ...released } = v1;
  void _type;
  return releaseStatementV2(released as Parameters<typeof releaseStatementV2>[0]);
}

export async function resignHybrid(signer: HybridSigner, opts: { write: boolean }): Promise<ResignResult> {
  const planned: { id: string; slug: string; version: string; statement: string }[] = [];
  const noStatement: string[] = [];
  let current = 0;
  for (const { v, e } of servableVersions()) {
    const label = `${e.slug}@${v.version}`;
    const statement = statementV2From(v.signedStatement);
    if (!statement) {
      noStatement.push(label);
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
  return { sign: planned.map((p) => `${p.slug}@${p.version}`), current, noStatement, written: opts.write };
}
