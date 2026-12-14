// The signing jobs the worker runs at start and every minute
// (signServableVersions): versions that become servable again are signed by
// the current keys, the re-sign job builds only on a valid signed statement
// of the row itself, and the maintainers' view hides what isn't served.
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";
import { req } from "./helpers/http";
import { signIn, signOut } from "./helpers/session";

const { db } = await import("@/lib/db/client");
const schema = await import("@/lib/db/schema");
const { router } = await import("@/lib/api/router");
const { v2Routes } = await import("@/lib/api/v2");
const { v3Routes } = await import("@/lib/api/v3");
const { canonicalJson, resetSignerCache } = await import("@/lib/signing");
const { generateHybridSecret, hybridSignerFromSecret, resetHybridSignerCache } = await import("@/lib/signing/hybrid");
const { resignHybrid } = await import("@/lib/signing/resign-hybrid");
const { signServableVersions } = await import("@/lib/pipeline/publish");
const { suspend, unsuspend } = await import("@/lib/lifecycle");

const v2 = router(v2Routes);
const v3 = router(v3Routes, "/api/v3");
const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), "extdir-jobs-keys-"));
let edPrivate: crypto.KeyObject;

const row = (id: string) => db.select().from(schema.extensionVersions).where(eq(schema.extensionVersions.id, id)).get()!;
const ext = (slug: string) => db.select().from(schema.extensions).where(eq(schema.extensions.slug, slug)).get()!;
const STAFF = { kind: "admin" as const, id: "staff" };

/** Makes a fresh hybrid key the worker's key, as a key file with mode 600. */
async function useHybridKey(name: string) {
  const secret = await generateHybridSecret();
  const file = path.join(keyDir, `${name}.json`);
  fs.writeFileSync(file, secret, { mode: 0o600 });
  process.env.HYBRID_SIGNING_KEY_FILE = file;
  resetHybridSignerCache();
  return hybridSignerFromSecret(secret);
}

async function servedKeyId(slug: string, version: string): Promise<string | null> {
  const res = await v3("GET")(new Request(`https://extensions.test/api/v3/bundles/${slug}/${version}/signature`));
  return res.status === 200 ? (await res.json()).keyId : null;
}

beforeAll(async () => {
  await seed();
  db.insert(schema.authors).values({ id: "staff", githubId: 3001, githubLogin: "staff", displayName: "Staff", role: "admin" }).run();
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  edPrivate = privateKey;
  const file = path.join(keyDir, "signing.pem");
  fs.writeFileSync(file, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  process.env.SIGNING_KEY_FILE = file;
  resetSignerCache();
});

describe("a version that becomes servable again", () => {
  it("is signed by the active hybrid key when its extension is unsuspended after a rotation", async () => {
    const first = await useHybridKey("first");
    await signServableVersions();
    expect(await servedKeyId("nord", "2.0.0")).toBe(first.keyId);

    await suspend(ext("nord"), "checking a report", STAFF);
    const second = await useHybridKey("second");
    await signServableVersions();
    expect(row("ver-nord-200").hybridSigningKeyId).toBe(first.keyId); // not served, so not signed
    expect(await servedKeyId("jitsi-meet", "1.0.0")).toBe(second.keyId);

    await unsuspend(ext("nord"), STAFF);
    await signServableVersions(); // the worker's chores, within a minute of the unsuspend
    expect(await servedKeyId("nord", "2.0.0")).toBe(second.keyId);
  });

  it("is signed at unsuspend when its extension was suspended while the first --write ran", async () => {
    // evil is suspended in the seed: neither job ever signed it.
    expect(row("ver-evil-010")).toMatchObject({ signature: null, hybridSignature: null });
    const current = await useHybridKey("current");
    await signServableVersions();
    expect(row("ver-evil-010").hybridSignature).toBeNull();
    await unsuspend(ext("evil"), STAFF);
    await signServableVersions();
    expect(await servedKeyId("evil", "0.1.0")).toBe(current.keyId);
    await suspend(ext("evil"), "back to suspended", STAFF);
  });
});

describe("the re-sign job builds only on a valid signed statement of the row itself", () => {
  const restore = (id: string, saved: ReturnType<typeof row>) =>
    db.update(schema.extensionVersions).set({ signedStatement: saved.signedStatement, signature: saved.signature, signingKeyId: saved.signingKeyId }).where(eq(schema.extensionVersions.id, id)).run();

  it("leaves alone a row that carries another version's signed statement", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const own = row("ver-jitsi-1100");
    const other = row("ver-jitsi-100");
    db.update(schema.extensionVersions).set({ signedStatement: other.signedStatement, signature: other.signature, signingKeyId: other.signingKeyId }).where(eq(schema.extensionVersions.id, own.id)).run();
    try {
      const result = await resignHybrid(signer, { write: false });
      expect(result.noValidStatement).toContain("jitsi-meet@1.10.0");
      expect(result.sign).not.toContain("jitsi-meet@1.10.0");
    } finally {
      restore(own.id, own);
    }
  });

  it("leaves alone a statement whose signature doesn't verify", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const own = row("ver-jitsi-1100");
    const edited = JSON.stringify({ ...JSON.parse(own.signedStatement!), approvedAt: "2020-01-01T00:00:00.000Z" });
    db.update(schema.extensionVersions).set({ signedStatement: canonicalJson(JSON.parse(edited)) }).where(eq(schema.extensionVersions.id, own.id)).run();
    try {
      expect((await resignHybrid(signer, { write: false })).noValidStatement).toContain("jitsi-meet@1.10.0");
    } finally {
      restore(own.id, own);
    }
  });

  it("leaves alone a signed statement that isn't release v1", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const own = row("ver-jitsi-1100");
    const v2Statement = canonicalJson({ ...JSON.parse(own.signedStatement!), _type: "https://extensions.bulwarkmail.org/release/v2" });
    const signature = crypto.sign(null, Buffer.from(v2Statement, "utf8"), edPrivate).toString("base64");
    db.update(schema.extensionVersions).set({ signedStatement: v2Statement, signature }).where(eq(schema.extensionVersions.id, own.id)).run();
    try {
      expect((await resignHybrid(signer, { write: false })).noValidStatement).toContain("jitsi-meet@1.10.0");
    } finally {
      restore(own.id, own);
    }
  });
});

describe("the maintainers' view", () => {
  it("hides the directory signature of versions that aren't served", async () => {
    await signServableVersions();
    await signIn("staff");
    const manage = async () => (await (await v2("GET")(req("/api/v2/extensions/nord/manage"))).json()).data.versions as { version: string; signature: unknown }[];
    try {
      expect((await manage()).find((v) => v.version === "2.0.0")?.signature).toBeTruthy();
      await suspend(ext("nord"), "checking a report", STAFF);
      expect((await manage()).find((v) => v.version === "2.0.0")?.signature).toBeNull();
    } finally {
      signOut();
      await unsuspend(ext("nord"), STAFF);
    }
  });
});
