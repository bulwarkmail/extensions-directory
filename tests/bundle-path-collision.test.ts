// Publishing refuses to overwrite an existing bundle even when the version
// contains characters sanitized in storage (like semver build metadata "+").
import crypto from "crypto";
import fs from "fs";
import os from "os";
import path from "path";
import { beforeAll, describe, expect, it } from "vitest";
import { seed } from "./fixtures/seed";
import { db } from "@/lib/db/client";
import { authors, submissions } from "@/lib/db/schema";
import { PublishError, publishSubmission } from "@/lib/pipeline/publish";
import { stage } from "@/lib/pipeline/staging";
import { getStoredFile, storeBundleFile } from "@/lib/storage";
import { resetSignerCache } from "@/lib/signing";

beforeAll(async () => {
  await seed();
  await db.insert(authors).values({ id: "staff-bcol", githubId: 5201, githubLogin: "staff-bcol", displayName: "Staff", role: "admin" });
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "extdir-bcol-")), "signing.pem");
  fs.writeFileSync(keyFile, privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  process.env.SIGNING_KEY_FILE = keyFile;
  resetSignerCache();
});

describe("bundle immutability with sanitized version paths", () => {
  it("refuses to overwrite an existing stored bundle for a +build version", async () => {
    const version = "3.0.0+build.1";
    const original = Buffer.from("original-published-bytes");
    const stored = await storeBundleFile("jitsi-meet", version, original);

    const replacement = Buffer.from("different-replacement-bytes");
    const replacementHash = crypto.createHash("sha256").update(replacement).digest("hex");
    const subId = crypto.randomUUID();
    const stagedRel = await stage(subId, "bundle.zip", replacement);

    const sub = db.insert(submissions).values({
      id: subId,
      extensionId: "ext-jitsi",
      authorId: "author-alice",
      type: "new_version",
      githubRepo: "alice/jitsi",
      githubTag: `v${version}`,
      subpath: "",
      sourceHost: "github.com",
      sourceCommit: "c".repeat(40),
      slug: "jitsi-meet",
      version,
      manifestSnapshot: { id: "jitsi-meet", name: "Jitsi Meet", version, description: "desc", type: "hook", entrypoint: "index.js", permissions: [] },
      artifactPath: stagedRel,
      artifactSha256: replacementHash,
      artifactSize: replacement.length,
      status: "publishing",
      reviewedBy: "staff-bcol",
      dryRun: false,
    }).returning().get();

    await expect(publishSubmission(sub)).rejects.toThrow(PublishError);
    expect((await getStoredFile(stored.path))?.toString()).toBe("original-published-bytes");
  });
});
