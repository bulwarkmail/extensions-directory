// /api/v3: the post-quantum keyring and signature documents, the two signing
// jobs that fill the signatures, and the v1 answers old webmails keep getting.
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";

const { db } = await import("@/lib/db/client");
const schema = await import("@/lib/db/schema");
const { router } = await import("@/lib/api/router");
const { v2Routes } = await import("@/lib/api/v2");
const { v3Routes } = await import("@/lib/api/v3");
const { resetSignerCache } = await import("@/lib/signing");
const { generateHybridSecret, hybridSignerFromSecret, verifyHybrid, RELEASE_CONTEXT } = await import("@/lib/signing/hybrid");
const { resignHybrid } = await import("@/lib/signing/resign-hybrid");
const { signPublishedVersions } = await import("@/lib/pipeline/publish");

const v2 = router(v2Routes);
const v3 = router(v3Routes, "/api/v3");
const get = (dispatch: typeof v2, url: string) => dispatch("GET")(new Request(`https://extensions.test${url}`));

const versionRow = (id: string) => db.select().from(schema.extensionVersions).where(eq(schema.extensionVersions.id, id)).get()!;
const hybridColumns = () => db.select({ id: schema.extensionVersions.id, s: schema.extensionVersions.hybridSignature, k: schema.extensionVersions.hybridSigningKeyId, t: schema.extensionVersions.hybridSignedStatement }).from(schema.extensionVersions).all();
const auditCount = (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action)).all().length;

// The seed's versions that the bundle download doesn't serve.
const REJECTED = "ver-jitsi-rej"; // jitsi-meet 1.12.0, review status rejected
const SUSPENDED = "ver-evil-010"; // evil 0.1.0, approved, extension suspended

beforeAll(async () => {
  await seed();
  // The Ed25519 job runs first, as at worker start: the re-sign job builds on its statements.
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "extdir-v3-key-")), "signing.pem");
  fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  process.env.SIGNING_KEY_FILE = keyFile;
  resetSignerCache();
  await signPublishedVersions();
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

describe("the Ed25519 signing job", () => {
  it("signs what the bundle download serves and nothing else", () => {
    expect(versionRow("ver-jitsi-100").signature).toBeTruthy();
    expect(versionRow(REJECTED).signature).toBeNull();
    expect(versionRow(SUSPENDED).signature).toBeNull();
  });
});

describe("signature documents and the re-sign job", () => {
  it("a dry run lists the servable versions and writes nothing", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const before = hybridColumns();
    const audits = auditCount("version.sign_hybrid");
    const result = await resignHybrid(signer, { write: false });
    expect(result.written).toBe(false);
    expect(result.sign).toContain("jitsi-meet@1.0.0");
    expect(result.sign).not.toContain("jitsi-meet@1.12.0"); // rejected
    expect(result.sign).not.toContain("evil@0.1.0"); // suspended extension
    expect(hybridColumns()).toEqual(before);
    expect(before.every((r) => r.s === null && r.k === null && r.t === null)).toBe(true);
    expect(auditCount("version.sign_hybrid")).toBe(audits);
    expect((await get(v3, "/api/v3/bundles/jitsi-meet/1.0.0/signature")).status).toBe(404);
  });

  it("--write signs every servable version over its signed v1 statement, with an audit entry each", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const result = await resignHybrid(signer, { write: true });
    expect(result.sign.length).toBeGreaterThan(0);
    expect(auditCount("version.sign_hybrid")).toBe(result.sign.length);
    expect(await resignHybrid(signer, { write: false })).toMatchObject({ sign: [], current: result.sign.length });
    expect(versionRow(REJECTED).hybridSignature).toBeNull();
    expect(versionRow(SUSPENDED).hybridSignature).toBeNull();

    const res = await get(v3, "/api/v3/bundles/jitsi-meet/1.0.0/signature");
    expect(res.status).toBe(200);
    const doc = await res.json();
    expect(doc).toMatchObject({ alg: "mldsa65-ed25519", keyId: signer.keyId });
    const statement = Buffer.from(doc.statement, "base64").toString("utf8");
    expect(await verifyHybrid(signer.publicKey, statement, doc.signature, RELEASE_CONTEXT)).toBe(true);
    const v = versionRow("ver-jitsi-100");
    expect(JSON.parse(statement)).toEqual({ ...JSON.parse(v.signedStatement!), _type: "https://extensions.bulwarkmail.org/release/v2", alg: "mldsa65-ed25519" });
  });

  it("can run again after stopping half-way, and leaves a version without a v1 statement alone", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    let calls = 0;
    const failing = { ...signer, sign: async (data: string, context: typeof RELEASE_CONTEXT) => {
      if (++calls === 2) throw new Error("the signer stopped");
      return signer.sign(data, context);
    } };
    await expect(resignHybrid(failing, { write: true })).rejects.toThrow(/stopped/);
    const signedBefore = hybridColumns().filter((r) => r.k === signer.keyId).length;
    expect(signedBefore).toBe(1);
    db.update(schema.extensionVersions).set({ signedStatement: null }).where(eq(schema.extensionVersions.id, "ver-nord-200")).run();
    const rerun = await resignHybrid(signer, { write: true });
    expect(rerun.current).toBe(1);
    expect(rerun.noValidStatement).toEqual(["nord@2.0.0"]);
    expect(hybridColumns().filter((r) => r.k === signer.keyId).length).toBe(signedBefore + rerun.sign.length);
  });

  it("are not served for versions the bundle download doesn't serve, also when a signature is stored", async () => {
    // A version signed while it was served, then suspended: the signature stays in the row, the endpoint keeps it.
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    db.update(schema.extensionVersions).set({ hybridSignature: "x", hybridSigningKeyId: signer.keyId, hybridSignedStatement: "{}" }).where(eq(schema.extensionVersions.id, SUSPENDED)).run();
    expect((await get(v3, "/api/v3/bundles/jitsi-meet/1.12.0/signature")).status).toBe(404); // rejected
    expect((await get(v3, "/api/v3/bundles/evil/0.1.0/signature")).status).toBe(404); // suspended
    expect((await get(v3, "/api/v3/bundles/nope/1.0.0/signature")).status).toBe(404);
  });
});
