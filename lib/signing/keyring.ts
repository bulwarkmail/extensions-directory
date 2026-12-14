// The keyring: which online keys sign bundles, signed by an offline root key.
// Built and signed on a workstation (scripts/keys.ts keyring), imported on
// the server (scripts/keys.ts import), which only accepts a document signed
// by a root key it trusts (EXTENSIONS_ROOT_KEYS).
//
// Two keyrings live side by side: v1 (Ed25519 root and keys, /api/v2/keys)
// for webmails that only know Ed25519, and v2 (mldsa65-ed25519 root and
// keys, /api/v3/keys, ./hybrid.ts). Each is imported and served on its own.
import crypto from "crypto";
import type Database from "better-sqlite3";
import { keyIdOf, keyringPayload, rawPublicKey, verifyKeyring, type Keyring, type KeyringBody } from "./index";
import { HYBRID_ALG, KEYRING_TYPE_V2, hybridPublicKeyBytes, verifyKeyringV2, type AlgKey, type KeyringV2 } from "./hybrid";

export const KEYRING_TYPE_V1 = "https://extensions.bulwarkmail.org/keyring/v1";

/**
 * EXTENSIONS_ROOT_KEYS: comma-separated, each either a base64 raw Ed25519
 * public key or `mldsa65-ed25519:<base64>`. Any other `<alg>:` prefix is
 * refused, never read as Ed25519.
 */
export async function parseRootKeys(env: string | undefined): Promise<Record<string, AlgKey>> {
  const out: Record<string, AlgKey> = {};
  for (const part of (env ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
    const colon = part.indexOf(":");
    if (colon >= 0) {
      const alg = part.slice(0, colon);
      const publicKey = part.slice(colon + 1);
      if (alg !== HYBRID_ALG) throw new Error(`EXTENSIONS_ROOT_KEYS: unknown key algorithm ${alg}`);
      const raw = await hybridPublicKeyBytes(publicKey);
      if (!raw) throw new Error(`EXTENSIONS_ROOT_KEYS: not a ${HYBRID_ALG} public key`);
      out[keyIdOf(raw)] = { alg, publicKey };
      continue;
    }
    const raw = Buffer.from(part, "base64");
    if (raw.length !== 32) throw new Error("EXTENSIONS_ROOT_KEYS holds base64 raw Ed25519 public keys or mldsa65-ed25519:<base64>, comma-separated");
    out[keyIdOf(raw)] = { alg: "ed25519", publicKey: part };
  }
  return out;
}

/** The Ed25519 roots, in the form the v1 keyring check takes. */
export function ed25519Roots(roots: Record<string, AlgKey>): Record<string, string> {
  return Object.fromEntries(Object.entries(roots).filter(([, k]) => k.alg === "ed25519").map(([id, k]) => [id, k.publicKey]));
}

export function signKeyring(body: Omit<KeyringBody, "_type" | "rootKeyId">, rootPem: string): Keyring {
  const priv = crypto.createPrivateKey({ key: rootPem, format: "pem" });
  if (priv.asymmetricKeyType !== "ed25519") throw new Error("The root key must be Ed25519");
  const rootKeyId = keyIdOf(rawPublicKey(crypto.createPublicKey(priv)));
  const full: KeyringBody = { _type: KEYRING_TYPE_V1, rootKeyId, ...body };
  return { ...full, signature: crypto.sign(null, Buffer.from(keyringPayload(full), "utf8"), priv).toString("base64") };
}

interface StoredKey { keyId: string; alg: string; publicKey: string; status: string; notBefore: string; notAfter: string | null }

/**
 * Store a keyring after checking its root signature and that it is newer
 * than the current one of the same version. A v1 keyring needs an Ed25519
 * root and lists Ed25519 keys only; a v2 keyring needs a hybrid root and
 * lists hybrid keys only.
 */
export async function importKeyring(sqlite: Database.Database, doc: Keyring | KeyringV2, rootKeys: Record<string, AlgKey>): Promise<void> {
  let version: 1 | 2;
  let keys: StoredKey[];
  if (doc?._type === KEYRING_TYPE_V1) {
    const v1 = doc as Keyring;
    if (!verifyKeyring(v1, ed25519Roots(rootKeys))) throw new Error("The keyring is not signed by a trusted root key");
    for (const k of v1.keys) {
      if ((k as { alg?: unknown }).alg !== undefined && (k as { alg?: unknown }).alg !== "ed25519") throw new Error(`Key ${k.keyId} is not an Ed25519 key`);
      if (Buffer.from(k.publicKey, "base64").length !== 32 || keyIdOf(Buffer.from(k.publicKey, "base64")) !== k.keyId) throw new Error(`Key ${k.keyId} does not match its public key`);
    }
    version = 1;
    keys = v1.keys.map((k) => ({ ...k, alg: "ed25519" }));
  } else if (doc?._type === KEYRING_TYPE_V2) {
    // verifyKeyringV2 also checks that every key is a hybrid key matching its keyId.
    if (!(await verifyKeyringV2(doc as KeyringV2, rootKeys))) throw new Error("The keyring is not signed by a trusted post-quantum root key");
    version = 2;
    keys = (doc as KeyringV2).keys;
  } else {
    throw new Error("Not a keyring document");
  }
  const current = sqlite.prepare("select document from keyrings where version = ? order by id desc limit 1").get(version) as { document: string } | undefined;
  if (current && Date.parse(JSON.parse(current.document).issuedAt) >= Date.parse(doc.issuedAt)) throw new Error("The keyring is not newer than the one in use");
  sqlite.transaction(() => {
    sqlite.prepare("insert into keyrings (document, version, created_at) values (?, ?, unixepoch())").run(JSON.stringify(doc), version);
    const upsert = sqlite.prepare(`insert into signing_keys (key_id, alg, public_key, status, not_before, not_after, created_at) values (?, ?, ?, ?, ?, ?, unixepoch())
      on conflict(key_id) do update set status = excluded.status, not_before = excluded.not_before, not_after = excluded.not_after`);
    for (const k of keys) upsert.run(k.keyId, k.alg, k.publicKey, k.status, Math.floor(Date.parse(k.notBefore) / 1000), k.notAfter ? Math.floor(Date.parse(k.notAfter) / 1000) : null);
  })();
}
