// /api/v3: the post-quantum signatures (lib/signing/hybrid.ts). Everything
// else stays at /api/v2, and the Ed25519 keyring and bundle headers stay
// served there for webmails that only know those.
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { extensionVersions, keyrings } from "@/lib/db/schema";
import { HttpError } from "@/lib/auth/session";
import { extensionBySlug } from "@/lib/catalog";
import { servable } from "@/lib/bundle-response";
import { signatureDocument } from "@/lib/signing/hybrid";
import type { Route } from "./router";

export const v3Routes: Route[] = [
  {
    method: "GET", path: "/keys", auth: null,
    handler: async () => {
      const doc = db.select().from(keyrings).where(eq(keyrings.version, 2)).orderBy(desc(keyrings.id)).limit(1).get();
      if (!doc) throw new HttpError(404, "No post-quantum keyring published yet", "not_found");
      return new Response(doc.document, { headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=300" } });
    },
  },
  {
    // The same versions the bundle download serves, and only with a hybrid signature.
    method: "GET", path: "/bundles/:slug/:version/signature", auth: null,
    handler: async ({ params }) => {
      const row = extensionBySlug(params.slug);
      const v = row ? db.select().from(extensionVersions).where(and(eq(extensionVersions.extensionId, row.e.id), eq(extensionVersions.version, params.version))).get() : null;
      if (!row || !servable(row.e, v)) throw new HttpError(404, "Version not found", "not_found");
      if (!v.hybridSignature || !v.hybridSignedStatement || !v.hybridSigningKeyId) {
        throw new HttpError(404, "This version has no post-quantum signature yet", "not_found");
      }
      return Response.json(signatureDocument(v.hybridSignedStatement, v.hybridSigningKeyId, v.hybridSignature), {
        // Short, like the keyring: a re-sign after a key rotation shows up within minutes.
        headers: { "Cache-Control": "public, max-age=300" },
      });
    },
  },
];
