// Writes directory-signing.vectors.json next to this file: a keyring v2 and a
// signature document as the directory serves them, signed by throwaway keys
// made here (their secrets are not kept), plus documents a webmail must
// refuse. The webmail's tests read the same file (copied byte for byte to
// lib/admin/__tests__/fixtures/), so the directory's output is checked by the
// webmail's verifier. Rerunning makes new keys and new bytes.
//
//   npx esbuild tests/fixtures/make-signing-vectors.ts --bundle --platform=node --format=esm --outfile=/tmp/make-signing-vectors.mjs
//   node /tmp/make-signing-vectors.mjs
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { canonicalJson, keyIdOf, rawPublicKey, releaseStatement } from "../../lib/signing";
import {
  HYBRID_ALG,
  KEYRING_CONTEXT,
  KEYRING_TYPE_V2,
  RELEASE_CONTEXT,
  formatHybridPublicKey,
  generateHybridSecret,
  hybridSignerFromSecret,
  releaseStatementV2,
  signKeyringV2,
  signatureDocument,
} from "../../lib/signing/hybrid";

const out = path.join(process.cwd(), "tests", "fixtures", "directory-signing.vectors.json");
const issuedAt = "2026-12-14T00:00:00.000Z";

async function main() {
  const rootSecret = await generateHybridSecret();
  const rootSigner = await hybridSignerFromSecret(rootSecret);
  const online = await hybridSignerFromSecret(await generateHybridSecret());
  const stranger = await hybridSignerFromSecret(await generateHybridSecret());
  const ed = crypto.generateKeyPairSync("ed25519");
  const edRoot = rawPublicKey(ed.publicKey);
  const edRootId = keyIdOf(edRoot);
  const edSign = (text: string) => crypto.sign(null, Buffer.from(text, "utf8"), ed.privateKey).toString("base64");

  const onlineEntry = { keyId: online.keyId, alg: HYBRID_ALG, publicKey: online.publicKey, status: "active" as const, notBefore: issuedAt, notAfter: null };
  const keyring = await signKeyringV2({ issuedAt, keys: [onlineEntry] }, rootSecret);

  const bundle = Buffer.from("PK\u0003\u0004 a stand-in for a plugin bundle; only its hash and size are signed");
  const release = {
    slug: "vector-plugin",
    version: "1.0.0",
    kind: "plugin" as const,
    bundle: { sha256: crypto.createHash("sha256").update(bundle).digest("hex"), size: bundle.length },
    source: { host: "github.com", repo: "bulwarkmail/vector-plugin", commit: "a".repeat(40), subpath: "" },
    approvedAt: "2026-12-14T00:00:00.000Z",
  };
  const statement = releaseStatementV2(release);
  const document = signatureDocument(statement, online.keyId, await online.sign(statement, RELEASE_CONTEXT));

  const body = { _type: KEYRING_TYPE_V2, rootKeyId: rootSigner.keyId, issuedAt, keys: [onlineEntry] };
  const edBody = { ...body, rootKeyId: edRootId };
  const v1WithHybrid = { _type: "https://extensions.bulwarkmail.org/keyring/v1", rootKeyId: edRootId, issuedAt, keys: [onlineEntry] };
  const v1Statement = releaseStatement(release);
  const otherBytes = releaseStatementV2({ ...release, bundle: { sha256: "0".repeat(64), size: release.bundle.size } });

  const vectors = {
    source: "extension-directory tests/fixtures/make-signing-vectors.ts: keyring v2 and a release v2 signature document as /api/v3 serves them. Throwaway keys, secrets not kept.",
    rootKey: formatHybridPublicKey(rootSigner.publicKey),
    ed25519RootKey: edRoot.toString("base64"),
    keyring,
    release: { slug: release.slug, version: release.version, kind: release.kind, bundle: bundle.toString("base64") },
    signatureDocument: document,
    keyringMustFail: [
      { name: "keyring v2 signed by an Ed25519 root", roots: "ed25519+hybrid", keyring: { ...edBody, signature: { alg: "ed25519", value: edSign(canonicalJson(edBody)) } } },
      { name: "keyring v1 signed by an Ed25519 root, listing a hybrid key", roots: "ed25519+hybrid", keyring: { ...v1WithHybrid, signature: edSign(canonicalJson(v1WithHybrid)) } },
      { name: "keyring v2 signed under the release context", roots: "hybrid", keyring: { ...body, signature: { alg: HYBRID_ALG, value: await rootSigner.sign(canonicalJson(body), RELEASE_CONTEXT) } } },
      { name: "keyring v2 signed by a key that is not the root", roots: "hybrid", keyring: { ...body, signature: { alg: HYBRID_ALG, value: await stranger.sign(canonicalJson(body), KEYRING_CONTEXT) } } },
      { name: "keyring v2 with a key added after signing", roots: "hybrid", keyring: { ...keyring, keys: [...keyring.keys, { ...onlineEntry, keyId: stranger.keyId, publicKey: stranger.publicKey }] } },
    ],
    signatureMustFail: [
      { name: "a v1 statement signed by the hybrid online key", document: signatureDocument(v1Statement, online.keyId, await online.sign(v1Statement, RELEASE_CONTEXT)) },
      { name: "the document says ed25519", document: { ...document, alg: "ed25519" } },
      { name: "signed under the keyring context", document: signatureDocument(statement, online.keyId, await online.sign(statement, KEYRING_CONTEXT)) },
      { name: "signed by a key the keyring doesn't list", document: signatureDocument(statement, stranger.keyId, await stranger.sign(statement, RELEASE_CONTEXT)) },
      { name: "a statement for other bytes", document: signatureDocument(otherBytes, online.keyId, await online.sign(otherBytes, RELEASE_CONTEXT)) },
      { name: "the Ed25519 half alone", document: { ...document, signature: Buffer.from(document.signature, "base64").subarray(3309).toString("base64") } },
    ],
  };
  fs.writeFileSync(out, JSON.stringify(vectors, null, 1) + "\n");
  console.log(`wrote ${out}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
