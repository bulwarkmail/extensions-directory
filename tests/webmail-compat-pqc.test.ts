// The copy of the webmail's lib/pqc and the vector file both repos test must
// stay what the webmail has. scripts/sync-webmail-compat.mjs records the
// webmail's hashes when it copies (lib/webmail-compat/pqc/webmail-hashes.json);
// this recomputes them over the directory's files. A failure means a copy was
// edited by hand, or the shared vectors were made again without copying them
// to the webmail (or the other way round): sync again, or copy the vectors.
import crypto from "crypto";
import fs from "fs";
import path from "path";
import { describe, expect, it } from "vitest";
import recorded from "@/lib/webmail-compat/pqc/webmail-hashes.json";

const root = path.join(import.meta.dirname, "..");
const pqc = path.join(root, "lib", "webmail-compat", "pqc");
const lfHash = (text: string) => crypto.createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex");
const HEADER = /^\/\/ Copied from the webmail \([^\n]*\n\/\/ by scripts\/sync-webmail-compat\.mjs\.[^\n]*\n\/\* eslint-disable \*\/\n/;

/** The webmail's text of a copied file: the copy without the header the sync script puts on top. */
function webmailText(file: string): string {
  const text = fs.readFileSync(file, "utf8").replace(/\r\n/g, "\n");
  if (!file.endsWith(".ts")) return text;
  expect(text, `${path.basename(file)} has lost the sync header`).toMatch(HEADER);
  // A commit there would be one of a branch until it is merged, and gone after a squash.
  expect(text.split("\n")[0], `${path.basename(file)} names a webmail commit`).not.toMatch(/\b[0-9a-f]{7,40}\b/);
  return text.replace(HEADER, "");
}

describe("the copy of the webmail's lib/pqc", () => {
  const files = recorded.files as Record<string, string>;

  it.each(["bytes.ts", "ids.ts", "signature.ts"])("%s is the webmail's, byte for byte", (name) => {
    expect(lfHash(webmailText(path.join(pqc, name)))).toBe(files[`lib/pqc/${name}`]);
  });

  it("has the webmail's composite vectors", () => {
    expect(lfHash(webmailText(path.join(pqc, "mldsa65-ed25519.bulwark.json")))).toBe(files["lib/pqc/__tests__/fixtures/mldsa65-ed25519.bulwark.json"]);
  });

  it("copies nothing the hash list doesn't name", () => {
    const copied = fs.readdirSync(pqc).filter((f) => f !== "webmail-hashes.json").sort();
    expect(copied).toEqual(["bytes.ts", "ids.ts", "mldsa65-ed25519.bulwark.json", "signature.ts"]);
  });
});

describe("the signing vectors both repos test", () => {
  it("are the ones the webmail has", () => {
    const ours = fs.readFileSync(path.join(root, "tests", "fixtures", "directory-signing.vectors.json"), "utf8");
    expect(lfHash(ours)).toBe((recorded.files as Record<string, string>)["lib/admin/__tests__/fixtures/directory-signing.vectors.json"]);
  });
});
