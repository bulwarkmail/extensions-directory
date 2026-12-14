// Signs every approved version's release v2 statement with the hybrid online
// key, bundled to deploy/dist/resign-hybrid.cjs (npm run build:scripts).
// Runs on the server as the worker user (it reads the key):
//
//   node deploy/dist/resign-hybrid.cjs            # dry run: lists what it would sign
//   node deploy/dist/resign-hybrid.cjs --write    # signs and stores
//
// DATABASE_PATH and HYBRID_SIGNING_KEY_FILE come from the environment, as for
// the worker. Run it again any time: versions already signed by the current
// key over the same statement are left alone.
import { onlineHybridSigner } from "../lib/signing/hybrid";
import { resignHybrid } from "../lib/signing/resign-hybrid";

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== "--write");
  if (unknown.length) throw new Error(`Unknown argument ${unknown[0]}. Usage: resign-hybrid.cjs [--write]`);
  const signer = await onlineHybridSigner();
  if (!signer) throw new Error("HYBRID_SIGNING_KEY_FILE is not set");
  const result = await resignHybrid(signer, { write: args.includes("--write") });
  for (const label of result.sign) console.log(`${result.written ? "signed" : "would sign"} ${label}`);
  for (const label of result.noValidStatement) console.log(`left alone, no valid statement (no signed Ed25519 statement of its own that verifies): ${label}`);
  console.log(`${result.sign.length} ${result.written ? "signed" : "to sign (dry run, nothing written; add --write)"}, ${result.current} already signed by ${signer.keyId}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
