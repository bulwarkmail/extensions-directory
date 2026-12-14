// The post-quantum signatures: the scheme copied from the webmail against the
// webmail's own vectors, and the directory's documents against the vectors
// the webmail's tests read too (tests/fixtures/directory-signing.vectors.json).
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import webmailVectors from "@/lib/webmail-compat/pqc/mldsa65-ed25519.bulwark.json";
import directoryVectors from "@/tests/fixtures/directory-signing.vectors.json";
import { verifyComposite } from "@/lib/webmail-compat/pqc/signature";
import { canonicalJson, keyIdOf, rawPublicKey } from "./index";
import {
  HYBRID_ALG,
  KEYRING_CONTEXT,
  RELEASE_CONTEXT,
  formatHybridPublicKey,
  generateHybridSecret,
  hybridSignerFromSecret,
  onlineHybridSigner,
  resetHybridSignerCache,
  parseHybridSecret,
  releaseStatementV2,
  signKeyringV2,
  verifyHybrid,
  verifyKeyringV2,
  type KeyringV2,
} from "./hybrid";
import { importKeyring, parseRootKeys, signKeyring } from "./keyring";
import { keyFileProblem, SigningKeyError } from "./key-file";

const signKeyringPem = (body: Parameters<typeof signKeyring>[0], key: crypto.KeyObject) => signKeyring(body, key.export({ type: "pkcs8", format: "pem" }) as string);

const hex = (text: string) => new Uint8Array(Buffer.from(text, "hex"));
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("the webmail's composite vectors, through the copied scheme", () => {
  const v = webmailVectors;

  it("verifies the webmail's signature under its context", async () => {
    expect(await verifyComposite(hex(v.publicKey), hex(v.message), hex(v.signature), v.context as never)).toBe(true);
  });

  it.each(v.mustFail.map((entry) => [entry.name, entry] as const))("must fail: %s", async (_name, entry) => {
    expect(await verifyComposite(hex(entry.publicKey), hex(entry.message), hex(entry.signature), entry.context as never)).toBe(false);
  });

  it("names the directory's two contexts as the webmail does", () => {
    expect(v.contexts).toContain(KEYRING_CONTEXT);
    expect(v.contexts).toContain(RELEASE_CONTEXT);
  });
});

describe("hybrid signatures", () => {
  it("verify only for the data, the key and the use they were made for", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const other = await hybridSignerFromSecret(await generateHybridSecret());
    const sig = await signer.sign("statement", RELEASE_CONTEXT);
    expect(Buffer.from(signer.publicKey, "base64")).toHaveLength(1984);
    expect(Buffer.from(sig, "base64")).toHaveLength(3373);
    expect(await verifyHybrid(signer.publicKey, "statement", sig, RELEASE_CONTEXT)).toBe(true);
    expect(await verifyHybrid(signer.publicKey, "statement!", sig, RELEASE_CONTEXT)).toBe(false);
    expect(await verifyHybrid(signer.publicKey, "statement", sig, KEYRING_CONTEXT)).toBe(false);
    expect(await verifyHybrid(other.publicKey, "statement", sig, RELEASE_CONTEXT)).toBe(false);
  });

  it("need both halves", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const sig = Buffer.from(await signer.sign("statement", RELEASE_CONTEXT), "base64");
    for (const index of [0, 3308, 3309, 3372]) {
      const bad = Buffer.from(sig);
      bad[index] ^= 1;
      expect(await verifyHybrid(signer.publicKey, "statement", bad.toString("base64"), RELEASE_CONTEXT)).toBe(false);
    }
    const edHalfOnly = sig.subarray(3309).toString("base64");
    const edKeyOnly = Buffer.from(signer.publicKey, "base64").subarray(1952).toString("base64");
    expect(await verifyHybrid(edKeyOnly, "statement", edHalfOnly, RELEASE_CONTEXT)).toBe(false);
  });

  it("take canonical base64 only", async () => {
    const signer = await hybridSignerFromSecret(await generateHybridSecret());
    const sig = await signer.sign("statement", RELEASE_CONTEXT);
    expect(await verifyHybrid(signer.publicKey, "statement", ` ${sig}`, RELEASE_CONTEXT)).toBe(false);
    expect(await verifyHybrid(signer.publicKey, "statement", sig.replace(/=+$/, ""), RELEASE_CONTEXT)).toBe(false);
  });

  it("read a secret key only in its own form", async () => {
    const text = await generateHybridSecret();
    expect(parseHybridSecret(text)).toHaveLength(64);
    const { secretKey } = JSON.parse(text);
    expect(() => parseHybridSecret(JSON.stringify({ alg: "ed25519", secretKey }))).toThrow(/alg/);
    expect(() => parseHybridSecret(JSON.stringify({ alg: HYBRID_ALG, secretKey: b64(new Uint8Array(32)) }))).toThrow(/64 bytes/);
  });

  it("sign release v2: v1 plus the algorithm", () => {
    const statement = JSON.parse(releaseStatementV2({ slug: "a", version: "1.0.0", kind: "plugin", bundle: { sha256: "ab".repeat(32), size: 1 }, source: { host: "github.com", repo: "o/r", commit: null, subpath: "" }, approvedAt: "2026-12-14T00:00:00.000Z" }));
    expect(statement).toMatchObject({ _type: "https://extensions.bulwarkmail.org/release/v2", alg: HYBRID_ALG, slug: "a" });
  });
});

describe("root keys", () => {
  it("are raw Ed25519 or mldsa65-ed25519:<base64>, and any other algorithm is refused", async () => {
    const hybrid = await hybridSignerFromSecret(await generateHybridSecret());
    const ed = rawPublicKey(crypto.generateKeyPairSync("ed25519").publicKey).toString("base64");
    const roots = await parseRootKeys(`${ed}, ${formatHybridPublicKey(hybrid.publicKey)}`);
    expect(roots[hybrid.keyId]).toEqual({ alg: HYBRID_ALG, publicKey: hybrid.publicKey });
    expect(roots[keyIdOf(Buffer.from(ed, "base64"))]).toEqual({ alg: "ed25519", publicKey: ed });
    await expect(parseRootKeys(`ed448:${ed}`)).rejects.toThrow(/unknown key algorithm/);
    await expect(parseRootKeys(`${HYBRID_ALG}:${ed}`)).rejects.toThrow(/not a mldsa65-ed25519/);
  });
});

describe("keyring v2", () => {
  async function setup() {
    const rootSecret = await generateHybridSecret();
    const root = await hybridSignerFromSecret(rootSecret);
    const online = await hybridSignerFromSecret(await generateHybridSecret());
    const key = { keyId: online.keyId, alg: HYBRID_ALG, publicKey: online.publicKey, status: "active" as const, notBefore: "2026-12-14T00:00:00.000Z", notAfter: null };
    const doc = await signKeyringV2({ issuedAt: "2026-12-14T10:00:00.000Z", keys: [key] }, rootSecret);
    return { rootSecret, root, online, key, doc, roots: { [root.keyId]: { alg: HYBRID_ALG, publicKey: root.publicKey } } };
  }

  it("verifies under its hybrid root, and not after a change", async () => {
    const { doc, roots, key } = await setup();
    expect(await verifyKeyringV2(doc, roots)).toBe(true);
    expect(await verifyKeyringV2({ ...doc, issuedAt: "2027-01-01T00:00:00.000Z" }, roots)).toBe(false);
    expect(await verifyKeyringV2({ ...doc, keys: [{ ...key, status: "revoked" }] }, roots)).toBe(false);
  });

  it("is refused when the trusted key under its root id is an Ed25519 key", async () => {
    const { doc, root } = await setup();
    expect(await verifyKeyringV2(doc, { [root.keyId]: { alg: "ed25519", publicKey: root.publicKey } })).toBe(false);
  });

  it("is refused when a key is listed under another key's id", async () => {
    const { rootSecret, key, roots, root } = await setup();
    const other = await hybridSignerFromSecret(await generateHybridSecret());
    const misfiled = { ...key, keyId: other.keyId };
    await expect(signKeyringV2({ issuedAt: "2026-12-14T10:00:00.000Z", keys: [misfiled] }, rootSecret)).rejects.toThrow(/does not match its public key/);
    // Signed by hand past signKeyringV2's check: the verifier refuses it on its own.
    const body = { _type: "https://extensions.bulwarkmail.org/keyring/v2" as const, rootKeyId: root.keyId, issuedAt: "2026-12-14T10:00:00.000Z", keys: [misfiled] };
    const forged: KeyringV2 = { ...body, signature: { alg: HYBRID_ALG, value: await root.sign(canonicalJson(body), KEYRING_CONTEXT) } };
    expect(await verifyKeyringV2(forged, roots)).toBe(false);
  });

  it("is refused when its signature doesn't say it is hybrid", async () => {
    const { doc, roots } = await setup();
    expect(await verifyKeyringV2({ ...doc, signature: { ...doc.signature, alg: "ed25519" as never } }, roots)).toBe(false);
  });

  it("lists hybrid keys only", async () => {
    const { rootSecret, key, roots, root } = await setup();
    const ed = rawPublicKey(crypto.generateKeyPairSync("ed25519").publicKey).toString("base64");
    const edKey = { ...key, alg: "ed25519" as never, publicKey: ed, keyId: keyIdOf(Buffer.from(ed, "base64")) };
    await expect(signKeyringV2({ issuedAt: "2026-12-14T10:00:00.000Z", keys: [edKey] }, rootSecret)).rejects.toThrow(/not a mldsa65-ed25519 key/);
    // Signed by hand past signKeyringV2's check: the verifier refuses it on its own.
    const body = { _type: "https://extensions.bulwarkmail.org/keyring/v2" as const, rootKeyId: root.keyId, issuedAt: "2026-12-14T10:00:00.000Z", keys: [edKey] };
    const forged: KeyringV2 = { ...body, signature: { alg: HYBRID_ALG, value: await root.sign(canonicalJson(body), KEYRING_CONTEXT) } };
    expect(await verifyKeyringV2(forged, roots)).toBe(false);
  });
});

describe("keyring import", () => {
  const db = () => {
    const d = new Database(":memory:");
    d.exec("create table keyrings (id integer primary key autoincrement, document text not null, version integer not null default 1, created_at integer); create table signing_keys (key_id text primary key, alg text not null default 'ed25519', public_key text not null, status text not null, not_before integer not null, not_after integer, created_at integer);");
    return d;
  };

  it("stores v1 and v2 side by side, each only newer than its own kind", async () => {
    const rootSecret = await generateHybridSecret();
    const root = await hybridSignerFromSecret(rootSecret);
    const online = await hybridSignerFromSecret(await generateHybridSecret());
    const edRoot = crypto.generateKeyPairSync("ed25519");
    const edOnline = rawPublicKey(crypto.generateKeyPairSync("ed25519").publicKey).toString("base64");
    const roots = await parseRootKeys(`${rawPublicKey(edRoot.publicKey).toString("base64")},${formatHybridPublicKey(root.publicKey)}`);

    const v2 = await signKeyringV2({ issuedAt: "2026-12-14T12:00:00.000Z", keys: [{ keyId: online.keyId, alg: HYBRID_ALG, publicKey: online.publicKey, status: "active", notBefore: "2026-12-14T00:00:00.000Z", notAfter: null }] }, rootSecret);
    const v1 = signKeyringPem({ issuedAt: "2026-12-14T11:00:00.000Z", keys: [{ keyId: keyIdOf(Buffer.from(edOnline, "base64")), publicKey: edOnline, status: "active", notBefore: "2026-12-14T00:00:00.000Z", notAfter: null }] }, edRoot.privateKey);

    const sqlite = db();
    await importKeyring(sqlite, v2, roots);
    // Older than the v2 keyring, but the first v1: accepted.
    await importKeyring(sqlite, v1, roots);
    await expect(importKeyring(sqlite, v2, roots)).rejects.toThrow(/not newer/);
    expect(sqlite.prepare("select version from keyrings order by id").all()).toEqual([{ version: 2 }, { version: 1 }]);
    expect(sqlite.prepare("select key_id, alg from signing_keys order by alg").all()).toEqual([
      { key_id: keyIdOf(Buffer.from(edOnline, "base64")), alg: "ed25519" },
      { key_id: online.keyId, alg: HYBRID_ALG },
    ]);
  });

  it("refuses a v2 keyring when only Ed25519 roots are trusted", async () => {
    const rootSecret = await generateHybridSecret();
    const online = await hybridSignerFromSecret(await generateHybridSecret());
    const v2 = await signKeyringV2({ issuedAt: "2026-12-14T12:00:00.000Z", keys: [{ keyId: online.keyId, alg: HYBRID_ALG, publicKey: online.publicKey, status: "active", notBefore: "2026-12-14T00:00:00.000Z", notAfter: null }] }, rootSecret);
    const roots = await parseRootKeys(rawPublicKey(crypto.generateKeyPairSync("ed25519").publicKey).toString("base64"));
    await expect(importKeyring(db(), v2, roots)).rejects.toThrow(/post-quantum root/);
  });

  it("refuses a v1 keyring that lists a hybrid key", async () => {
    const edRoot = crypto.generateKeyPairSync("ed25519");
    const online = await hybridSignerFromSecret(await generateHybridSecret());
    const roots = await parseRootKeys(rawPublicKey(edRoot.publicKey).toString("base64"));
    const v1 = signKeyringPem({ issuedAt: "2026-12-14T11:00:00.000Z", keys: [{ keyId: online.keyId, alg: HYBRID_ALG, publicKey: online.publicKey, status: "active", notBefore: "2026-12-14T00:00:00.000Z", notAfter: null } as never] }, edRoot.privateKey);
    await expect(importKeyring(db(), v1, roots)).rejects.toThrow(/not an Ed25519 key/);
  });
});

describe("the vectors the webmail checks too", () => {
  const v = directoryVectors;
  const statementOf = (doc: { statement: string }) => Buffer.from(doc.statement, "base64").toString("utf8");

  it("verify with the directory's own code", async () => {
    const roots = await parseRootKeys(v.rootKey);
    expect(await verifyKeyringV2(v.keyring as KeyringV2, roots)).toBe(true);
    const key = v.keyring.keys.find((k) => k.keyId === v.signatureDocument.keyId)!;
    expect(await verifyHybrid(key.publicKey, statementOf(v.signatureDocument), v.signatureDocument.signature, RELEASE_CONTEXT)).toBe(true);
    const bundle = Buffer.from(v.release.bundle, "base64");
    expect(JSON.parse(statementOf(v.signatureDocument)).bundle).toEqual({ sha256: crypto.createHash("sha256").update(bundle).digest("hex"), size: bundle.length });
  });

  it.each(v.keyringMustFail.map((entry) => [entry.name, entry] as const))("keyring must fail: %s", async (_name, entry) => {
    const roots = await parseRootKeys(entry.roots === "hybrid" ? v.rootKey : `${v.ed25519RootKey},${v.rootKey}`);
    expect(await verifyKeyringV2(entry.keyring as KeyringV2, roots)).toBe(false);
  });

  it.each(v.signatureMustFail.filter((e) => !e.name.includes("v1 statement") && !e.name.includes("says ed25519") && !e.name.includes("other bytes")).map((entry) => [entry.name, entry] as const))("signature must fail: %s", async (_name, entry) => {
    const key = v.keyring.keys.find((k) => k.keyId === entry.document.keyId);
    const ok = key ? await verifyHybrid(key.publicKey, statementOf(entry.document), entry.document.signature, RELEASE_CONTEXT) : false;
    expect(ok).toBe(false);
  });
});

describe("signing key files", () => {
  const keyFile = (mode: number) => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "extdir-keyfile-")), "signing-hybrid.json");
    fs.writeFileSync(file, "{}");
    fs.chmodSync(file, mode);
    return file;
  };

  it.skipIf(process.platform === "win32")("are refused for the hybrid key when others can read them, with the fix in the message", async () => {
    const loose = keyFile(0o644);
    expect(keyFileProblem(loose)).toBe(`${loose} can be read by other users (mode 0644). Make it readable by the worker user only: chmod 600 ${loose}`);
    expect(keyFileProblem(keyFile(0o600))).toBeNull();
    process.env.HYBRID_SIGNING_KEY_FILE = loose;
    resetHybridSignerCache();
    try {
      const error = await onlineHybridSigner().then(() => null, (err: unknown) => err);
      expect(error).toBeInstanceOf(SigningKeyError);
      expect((error as SigningKeyError).message).toBe("the directory's signing key is not set up");
      expect((error as SigningKeyError).detail).toMatch(/^HYBRID_SIGNING_KEY_FILE: .*chmod 600/);
    } finally {
      delete process.env.HYBRID_SIGNING_KEY_FILE;
      resetHybridSignerCache();
    }
  });

  it("are not checked where the platform has no file modes", () => {
    expect(keyFileProblem(keyFile(0o644), "win32")).toBeNull();
  });
});
