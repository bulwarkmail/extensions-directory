// Post-quantum directory signatures: `mldsa65-ed25519`, ML-DSA-65 and
// Ed25519 together (RFC 10073 composite), both of which must verify.
//
// The scheme itself is the webmail's lib/pqc, copied into
// lib/webmail-compat/pqc by scripts/sync-webmail-compat.mjs, so what the
// directory signs is byte for byte what the webmail verifies. Every
// signature names its use (keyring or release statement) as the composite's
// context, and every key and signature carries its algorithm id.
//
// What the webmail fetches (the Ed25519 formats in ./index.ts stay served
// unchanged for webmails that don't know these):
//
//   GET /api/v3/keys      keyring v2, signed by the hybrid offline root
//   GET /api/v3/bundles/<slug>/<version>/signature
//                         { statement, alg, keyId, signature }, the statement
//                         is release v2, signed by a hybrid online key
//
// The signature is a document of its own instead of a response header:
// 4.5 KB of base64 in one header is past the header buffer of common proxies.
import { fromBase64, toBase64, utf8 } from "@/lib/webmail-compat/pqc/bytes";
import { ALG_MLDSA65_ED25519, SIGNATURE_CONTEXTS } from "@/lib/webmail-compat/pqc/ids";
import {
  COMPOSITE_PUBLIC_KEY_BYTES,
  COMPOSITE_SECRET_KEY_BYTES,
  compositePublicKey,
  generateCompositeKeyPair,
  isAcceptableCompositePublicKey,
  signComposite,
  verifyComposite,
} from "@/lib/webmail-compat/pqc/signature";
import { canonicalJson, keyIdOf, type ReleaseStatement } from "./index";
import { readKeyFile, SigningKeyError } from "./key-file";

// Annotated, so the literal type survives in object literals.
export const HYBRID_ALG: typeof ALG_MLDSA65_ED25519 = ALG_MLDSA65_ED25519;
export const STATEMENT_TYPE_V2 = "https://extensions.bulwarkmail.org/release/v2";
export const KEYRING_TYPE_V2 = "https://extensions.bulwarkmail.org/keyring/v2";

/** Which of the two Bulwark directory uses a signature is for. */
export type HybridContext = typeof SIGNATURE_CONTEXTS.directoryKeyring | typeof SIGNATURE_CONTEXTS.directoryRelease;
export const KEYRING_CONTEXT: HybridContext = SIGNATURE_CONTEXTS.directoryKeyring;
export const RELEASE_CONTEXT: HybridContext = SIGNATURE_CONTEXTS.directoryRelease;

/** A public key with its algorithm, as root keys are configured and pinned. */
export interface AlgKey {
  alg: string;
  publicKey: string;
}

/** `mldsa65-ed25519:<base64>`, the text form of a hybrid public key in settings and on the command line. */
export function formatHybridPublicKey(publicKey: string): string {
  return `${HYBRID_ALG}:${publicKey}`;
}

/** Decoded hybrid public key, or null when it isn't one: wrong length, not canonical base64, an unusable Ed25519 half. */
export async function hybridPublicKeyBytes(publicKey: string): Promise<Uint8Array | null> {
  let raw: Uint8Array;
  try {
    raw = fromBase64(publicKey);
  } catch {
    return null;
  }
  if (raw.length !== COMPOSITE_PUBLIC_KEY_BYTES) return null;
  return (await isAcceptableCompositePublicKey(raw)) ? raw : null;
}

// ── secret keys ─────────────────────────────────────────────────────────────

/**
 * A hybrid secret key as stored in a file or the vault:
 * {"alg":"mldsa65-ed25519","secretKey":"<base64 of 64 bytes>"}, the ML-DSA-65
 * seed followed by the Ed25519 private key.
 */
export function parseHybridSecret(text: string): Uint8Array {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("Not a hybrid secret key: expected JSON with alg and secretKey");
  }
  const doc = parsed as { alg?: unknown; secretKey?: unknown };
  if (!doc || typeof doc !== "object" || doc.alg !== HYBRID_ALG) throw new Error(`Not a hybrid secret key: alg must be ${HYBRID_ALG}`);
  let secret: Uint8Array;
  try {
    secret = fromBase64(String(doc.secretKey));
  } catch {
    throw new Error("Not a hybrid secret key: secretKey is not canonical base64");
  }
  if (secret.length !== COMPOSITE_SECRET_KEY_BYTES) throw new Error(`Not a hybrid secret key: secretKey must be ${COMPOSITE_SECRET_KEY_BYTES} bytes`);
  return secret;
}

export function isHybridSecretText(text: string): boolean {
  return text.trimStart().startsWith("{");
}

/** A fresh hybrid secret key in the stored form. Both halves from fresh randomness. */
export async function generateHybridSecret(): Promise<string> {
  const { secretKey } = await generateCompositeKeyPair();
  return `${JSON.stringify({ alg: HYBRID_ALG, secretKey: toBase64(secretKey) })}\n`;
}

export interface HybridSigner {
  alg: typeof HYBRID_ALG;
  keyId: string;
  /** Base64 of the 1984-byte composite public key. */
  publicKey: string;
  /** Base64 of the 3373-byte composite signature over the UTF-8 of `data`. */
  sign(data: string, context: HybridContext): Promise<string>;
}

export async function hybridSignerFromSecret(text: string): Promise<HybridSigner> {
  const secret = parseHybridSecret(text);
  const publicKey = await compositePublicKey(secret);
  return {
    alg: HYBRID_ALG,
    keyId: keyIdOf(publicKey),
    publicKey: toBase64(publicKey),
    sign: async (data, context) => toBase64(await signComposite(secret, utf8(data), context)),
  };
}

let cached: Promise<HybridSigner | null> | undefined;
/** The hybrid online signer (HYBRID_SIGNING_KEY_FILE), or null when this process has none (the web app). */
export function onlineHybridSigner(): Promise<HybridSigner | null> {
  if (cached !== undefined) return cached;
  const file = process.env.HYBRID_SIGNING_KEY_FILE?.trim();
  let text: string;
  try {
    text = file ? readKeyFile("HYBRID_SIGNING_KEY_FILE", file, true) : "";
  } catch (err) {
    return Promise.reject(err);
  }
  cached = file ? hybridSignerFromSecret(text).catch((err) => {
    throw new SigningKeyError(`HYBRID_SIGNING_KEY_FILE: ${err instanceof Error ? err.message : String(err)}`);
  }) : Promise.resolve(null);
  cached.catch(() => { cached = undefined; });
  return cached;
}

export function resetHybridSignerCache(): void {
  cached = undefined;
}

/** True only for a hybrid signature that verifies under this key and context. Any malformed input: false. */
export async function verifyHybrid(publicKey: string, data: string, signature: string, context: HybridContext): Promise<boolean> {
  const key = await hybridPublicKeyBytes(publicKey);
  if (!key) return false;
  let sig: Uint8Array;
  try {
    sig = fromBase64(signature);
  } catch {
    return false;
  }
  return verifyComposite(key, utf8(data), sig, context);
}

// ── release statements v2 ───────────────────────────────────────────────────

export interface ReleaseStatementV2 extends Omit<ReleaseStatement, "_type"> {
  _type: typeof STATEMENT_TYPE_V2;
  alg: typeof HYBRID_ALG;
}

/** Release v1 plus the algorithm id, as canonical JSON. */
export function releaseStatementV2(s: Omit<ReleaseStatement, "_type">): string {
  return canonicalJson({ ...s, _type: STATEMENT_TYPE_V2, alg: HYBRID_ALG });
}

/** What GET /api/v3/bundles/<slug>/<version>/signature answers. */
export interface SignatureDocument {
  /** Base64 of the canonical statement's UTF-8. */
  statement: string;
  alg: typeof HYBRID_ALG;
  keyId: string;
  signature: string;
}

export function signatureDocument(statement: string, keyId: string, signature: string): SignatureDocument {
  return { statement: Buffer.from(statement, "utf8").toString("base64"), alg: HYBRID_ALG, keyId, signature };
}

// ── keyring v2 ──────────────────────────────────────────────────────────────

export interface KeyringV2Key {
  keyId: string;
  alg: typeof HYBRID_ALG;
  publicKey: string;
  status: "active" | "retired" | "revoked";
  notBefore: string;
  notAfter: string | null;
}

export interface KeyringV2Body {
  _type: typeof KEYRING_TYPE_V2;
  issuedAt: string;
  rootKeyId: string;
  keys: KeyringV2Key[];
}

export interface KeyringV2 extends KeyringV2Body {
  signature: { alg: typeof HYBRID_ALG; value: string };
}

/** Signs a keyring v2 with the hybrid root. Every listed key must be a hybrid key whose keyId matches it. */
export async function signKeyringV2(body: Omit<KeyringV2Body, "_type" | "rootKeyId">, rootSecretText: string): Promise<KeyringV2> {
  for (const k of body.keys) await assertHybridKeyEntry(k);
  const root = await hybridSignerFromSecret(rootSecretText);
  const full: KeyringV2Body = { _type: KEYRING_TYPE_V2, rootKeyId: root.keyId, issuedAt: body.issuedAt, keys: body.keys };
  return { ...full, signature: { alg: HYBRID_ALG, value: await root.sign(canonicalJson(full), KEYRING_CONTEXT) } };
}

async function assertHybridKeyEntry(k: { keyId?: unknown; alg?: unknown; publicKey?: unknown }): Promise<void> {
  if (k.alg !== HYBRID_ALG) throw new Error(`Key ${String(k.keyId)} is not a ${HYBRID_ALG} key`);
  const raw = typeof k.publicKey === "string" ? await hybridPublicKeyBytes(k.publicKey) : null;
  if (!raw || keyIdOf(raw) !== k.keyId) throw new Error(`Key ${String(k.keyId)} does not match its public key`);
}

/**
 * Whether a keyring v2 is signed by one of `roots` (keyId -> key with alg).
 * Only a hybrid root counts, the signature must say it is hybrid, and every
 * listed key must be a well-formed hybrid key whose keyId matches it.
 */
export async function verifyKeyringV2(doc: KeyringV2, roots: Record<string, AlgKey>): Promise<boolean> {
  if (!doc || typeof doc !== "object" || doc._type !== KEYRING_TYPE_V2) return false;
  if (!doc.signature || typeof doc.signature !== "object" || doc.signature.alg !== HYBRID_ALG || typeof doc.signature.value !== "string") return false;
  const root = Object.prototype.hasOwnProperty.call(roots, doc.rootKeyId) ? roots[doc.rootKeyId] : undefined;
  if (!root || root.alg !== HYBRID_ALG) return false;
  if (!Array.isArray(doc.keys)) return false;
  try {
    for (const k of doc.keys) await assertHybridKeyEntry(k);
  } catch {
    return false;
  }
  const { signature, ...body } = doc;
  return verifyHybrid(root.publicKey, canonicalJson(body), signature.value, KEYRING_CONTEXT);
}
