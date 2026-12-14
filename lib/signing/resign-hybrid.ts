// Signs the release v2 statement of every approved version with the hybrid
// online key (scripts/resign-hybrid.ts). Versions published before the
// directory had a hybrid key have only the Ed25519 signature; a webmail held
// to post-quantum signatures can't install them until this has run.
//
// Without `write` it only reports what it would sign and changes nothing.
import { eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { extensions, extensionVersions } from "@/lib/db/schema";
import { audit, SYSTEM } from "@/lib/audit";
import { RELEASE_CONTEXT, releaseStatementV2, type HybridSigner } from "./hybrid";

export interface ResignResult {
  /** `slug@version` of every version that gets (or would get) a new signature. */
  sign: string[];
  /** Versions already signed by this key over the same statement. */
  current: number;
  written: boolean;
}

export async function resignHybrid(signer: HybridSigner, opts: { write: boolean }): Promise<ResignResult> {
  const rows = await db
    .select({ v: extensionVersions, slug: extensions.slug, type: extensions.type })
    .from(extensionVersions)
    .innerJoin(extensions, eq(extensions.id, extensionVersions.extensionId))
    .where(eq(extensionVersions.reviewStatus, "approved"));
  const planned: { id: string; label: string; statement: string }[] = [];
  let current = 0;
  for (const { v, slug, type } of rows) {
    // The same fields the Ed25519 statement of this version holds (lib/pipeline/publish.ts).
    const statement = releaseStatementV2({
      slug,
      version: v.version,
      kind: type,
      bundle: { sha256: v.bundleSha256, size: v.bundleSize },
      source: { host: v.sourceHost ?? "github.com", repo: v.sourceRepo ?? "", commit: v.sourceCommit ?? null, subpath: v.sourceSubpath ?? "" },
      approvedAt: (v.publishedAt ?? v.createdAt ?? new Date(0)).toISOString(),
    });
    if (v.hybridSigningKeyId === signer.keyId && v.hybridSignature && v.hybridSignedStatement === statement) {
      current++;
      continue;
    }
    planned.push({ id: v.id, label: `${slug}@${v.version}`, statement });
  }
  if (opts.write) {
    for (const p of planned) {
      const signature = await signer.sign(p.statement, RELEASE_CONTEXT);
      await db.update(extensionVersions)
        .set({ hybridSignature: signature, hybridSigningKeyId: signer.keyId, hybridSignedStatement: p.statement })
        .where(eq(extensionVersions.id, p.id));
    }
    if (planned.length) await audit(SYSTEM, "versions.sign_hybrid", null, { keyId: signer.keyId, count: planned.length });
  }
  return { sign: planned.map((p) => p.label), current, written: opts.write };
}
