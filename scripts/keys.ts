// Signing key tooling, bundled to deploy/dist/keys.cjs (npm run build:scripts).
// README.md, "Signing keys", has the whole procedure.
//
// On a workstation, with the keys in the vault (never in files or output).
// A key goes into the item's hidden field private_key, never into the notes:
//
//   vw store "Bulwark extensions – root signing key" field:private_key --create --collection Agent -- node deploy/dist/keys.cjs generate
//   vw store "Bulwark extensions – online signing key" field:private_key --create --collection Agent -- node deploy/dist/keys.cjs generate
//   vw exec --file k="vault://Bulwark extensions – online signing key/field:private_key" -- node deploy/dist/keys.cjs public "{{file:k}}"
//   vw exec --file root="vault://Bulwark extensions – root signing key/field:private_key" -- \
//     node deploy/dist/keys.cjs keyring --root "{{file:root}}" --key <online public key>:active --out keyring.json
//
// `generate --hybrid` makes an mldsa65-ed25519 key instead; `public` prints it
// as mldsa65-ed25519:<base64>, and `keyring` with a hybrid root writes a
// keyring v2, whose --key values are mldsa65-ed25519:<base64>[:status].
//
// On the server (DATABASE_PATH and EXTENSIONS_ROOT_KEYS from .env):
//
//   node deploy/dist/keys.cjs import keyring.json
import crypto from "crypto";
import fs from "fs";
import Database from "better-sqlite3";
import { keyIdOf, rawPublicKey } from "../lib/signing";
import { importKeyring, parseRootKeys, signKeyring } from "../lib/signing/keyring";
import {
  HYBRID_ALG,
  formatHybridPublicKey,
  generateHybridSecret,
  hybridPublicKeyBytes,
  hybridSignerFromSecret,
  isHybridSecretText,
  signKeyringV2,
  type KeyringV2Key,
} from "../lib/signing/hybrid";

type Status = "active" | "retired" | "revoked";
const STATUSES: Status[] = ["active", "retired", "revoked"];

function flag(args: string[], name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === `--${name}` && args[i + 1]) out.push(args[++i]);
  return out;
}

function status(value: string | undefined): Status {
  const s = (value ?? "active") as Status;
  if (!STATUSES.includes(s)) throw new Error(`Unknown status ${value}`);
  return s;
}

async function hybridKeyEntries(values: string[], now: string): Promise<KeyringV2Key[]> {
  const keys: KeyringV2Key[] = [];
  for (const value of values) {
    const [alg, publicKey, st] = value.split(":");
    if (alg !== HYBRID_ALG || !publicKey) throw new Error(`A keyring v2 lists ${HYBRID_ALG}:<base64>[:status] keys only, not ${value.slice(0, 40)}`);
    const raw = await hybridPublicKeyBytes(publicKey);
    if (!raw) throw new Error(`${publicKey.slice(0, 40)}... is not a ${HYBRID_ALG} public key`);
    const s = status(st);
    keys.push({ keyId: keyIdOf(raw), alg: HYBRID_ALG, publicKey, status: s, notBefore: now, notAfter: s === "active" ? null : now });
  }
  return keys;
}

function ed25519KeyEntries(values: string[], now: string) {
  return values.map((k) => {
    const [publicKey, st] = k.split(":");
    const raw = Buffer.from(publicKey, "base64");
    if (raw.length !== 32) throw new Error(`${publicKey} is not a raw Ed25519 public key`);
    const s = status(st);
    return { keyId: keyIdOf(raw), publicKey, status: s, notBefore: now, notAfter: s === "active" ? null : now };
  });
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);
  switch (command) {
    case "generate": {
      // Prints the private key: only ever run this into `vw store`.
      if (args.includes("--hybrid")) {
        process.stdout.write(await generateHybridSecret());
        return;
      }
      const { privateKey } = crypto.generateKeyPairSync("ed25519");
      process.stdout.write(privateKey.export({ type: "pkcs8", format: "pem" }) as string);
      return;
    }
    case "public": {
      const text = fs.readFileSync(args[0], "utf8");
      if (isHybridSecretText(text)) {
        const signer = await hybridSignerFromSecret(text);
        console.log(`keyId ${signer.keyId}\npublicKey ${formatHybridPublicKey(signer.publicKey)}`);
        return;
      }
      const raw = rawPublicKey(crypto.createPublicKey(crypto.createPrivateKey(text)));
      console.log(`keyId ${keyIdOf(raw)}\npublicKey ${raw.toString("base64")}`);
      return;
    }
    case "keyring": {
      const [rootFile] = flag(args, "root");
      const [out] = flag(args, "out");
      if (!rootFile || !out) throw new Error("keyring --root <key file> --key <publicKey>[:active|retired|revoked] ... --out <file>");
      const now = new Date().toISOString();
      const rootText = fs.readFileSync(rootFile, "utf8");
      const hybrid = isHybridSecretText(rootText);
      const keys = hybrid ? await hybridKeyEntries(flag(args, "key"), now) : ed25519KeyEntries(flag(args, "key"), now);
      if (!keys.some((k) => k.status === "active")) throw new Error("A keyring needs one active key");
      const doc = hybrid ? await signKeyringV2({ issuedAt: now, keys: keys as KeyringV2Key[] }, rootText) : signKeyring({ issuedAt: now, keys }, rootText);
      fs.writeFileSync(out, JSON.stringify(doc, null, 2) + "\n");
      console.log(`wrote ${out}: ${hybrid ? "keyring v2, " : ""}root ${doc.rootKeyId}, keys ${keys.map((k) => `${k.keyId} ${k.status}`).join(", ")}`);
      return;
    }
    case "import": {
      const dbPath = process.env.DATABASE_PATH;
      if (!dbPath) throw new Error("DATABASE_PATH is not set");
      const roots = await parseRootKeys(process.env.EXTENSIONS_ROOT_KEYS);
      const sqlite = new Database(dbPath);
      try {
        await importKeyring(sqlite, JSON.parse(fs.readFileSync(args[0], "utf8")), roots);
      } finally {
        sqlite.close();
      }
      console.log("keyring imported");
      return;
    }
    default:
      console.log("Usage: keys.cjs generate [--hybrid] | public <key file> | keyring --root <key file> --key <pub>[:status] --out <file> | import <file>");
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
