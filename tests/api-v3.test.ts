// /api/v3: the post-quantum keyring and signature documents, the re-sign job
// that fills them, and the v1 answers old webmails keep getting.
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";

const { db } = await import("@/lib/db/client");
const schema = await import("@/lib/db/schema");
const { router } = await import("@/lib/api/router");
const { v2Routes } = await import("@/lib/api/v2");
const { v3Routes } = await import("@/lib/api/v3");
const { generateHybridSecret, hybridSignerFromSecret, verifyHybrid, RELEASE_CONTEXT } = await import("@/lib/signing/hybrid");
const { resignHybrid } = await import("@/lib/signing/resign-hybrid");

const v2 = router(v2Routes);
const v3 = router(v3Routes, "/api/v3");
const get = (dispatch: typeof v2, url: string) => dispatch("GET")(new Request(`https://extensions.test${url}`));

const hybridColumns = () => db.select({ id: schema.extensionVersions.id, s: schema.extensionVersions.hybridSignature, k: schema.extensionVersions.hybridSigningKeyId, t: schema.extensionVersions.hybridSignedStatement }).from(schema.extensionVersions).all();

beforeAll(async () => {
  await seed();
});

describe("keyrings", () => {
  it("serve v1 at /api/v2/keys and v2 at /api/v3/keys, also once v2 is the newer row", async () => {
    expect((await get(v3, "/api/v3/keys")).status).toBe(404);
    db.insert(schema.keyrings).values({ document: JSON.stringify({ _type: "https://extensions.bulwarkmail.org/keyring/v1", keys: [] }), version: 1 }).run();
    db.insert(schema.keyrings).values({ document: JSON.stringify({ _type: "https://extensions.bulwarkmail.org/keyring/v2", keys: [] }), version: 2 }).run();
    for (const url of ["/api/v2/keys", "/.well-known/bulwark-extension-keys.json"]) {
      const res = await get(v2, url);
      expect(res.status).toBe(200);
      expect((await res.json())._type).toBe("https://extensions.bulwarkmail.org/keyring/v1");
    }
    const res = await get(v3, "/api/v3/keys");
    expect(res.status).toBe(200);
    expect((await res.json())._type).toBe("https://extensions.bulwarkmail.org/keyring/v2");
  });
});

describe("signature documents and the re-sign job", () => {
  it("a dry run lists the approved versions and writes nothing", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const before = hybridColumns();
    const result = await resignHybrid(signer, { write: false });
    expect(result.written).toBe(false);
    expect(result.sign).toContain("jitsi-meet@1.0.0");
    expect(result.sign).not.toContain("jitsi-meet@1.12.0"); // rejected
    expect(hybridColumns()).toEqual(before);
    expect(before.every((r) => r.s === null && r.k === null && r.t === null)).toBe(true);
    expect((await get(v3, "/api/v3/bundles/jitsi-meet/1.0.0/signature")).status).toBe(404);
  });

  it("--write signs every approved version, and the document verifies against the bundle", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const result = await resignHybrid(signer, { write: true });
    expect(result.sign.length).toBeGreaterThan(0);
    expect(await resignHybrid(signer, { write: false })).toMatchObject({ sign: [], current: result.sign.length });

    const res = await get(v3, "/api/v3/bundles/jitsi-meet/1.0.0/signature");
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc).toMatchObject({ alg: "mldsa65-ed25519", keyId: signer.keyId });
    const statement = Buffer.from(doc.statement, "base64").toString("utf8");
    expect(await verifyHybrid(signer.publicKey, statement, doc.signature, RELEASE_CONTEXT)).toBe(true);
    const v = db.select().from(schema.extensionVersions).where(eq(schema.extensionVersions.id, "ver-jitsi-100")).get()!;
    expect(JSON.parse(statement)).toMatchObject({ _type: "https://extensions.bulwarkmail.org/release/v2", alg: "mldsa65-ed25519", slug: "jitsi-meet", version: "1.0.0", kind: "plugin", bundle: { sha256: v.bundleSha256, size: v.bundleSize } });
  });

  it("are not served for versions the bundle download doesn't serve", async () => {
    expect((await get(v3, "/api/v3/bundles/jitsi-meet/1.12.0/signature")).status).toBe(404); // rejected
    expect((await get(v3, "/api/v3/bundles/evil/0.1.0/signature")).status).toBe(404); // suspended
    expect((await get(v3, "/api/v3/bundles/nope/1.0.0/signature")).status).toBe(404);
  });
});
