// Renamed, org-moved, and deleted-then-recreated repositories on submission.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "../fixtures/seed";
import { addRepo, calls, fakeSource, plainPlugin, repos, resetFakes, sha } from "../helpers/fake-source";

vi.mock("@/lib/sources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sources")>()),
  source: () => ({
    ...fakeSource,
    async repoInfo(name: string) {
      // Simulate a GitHub redirect: old name resolves to the canonical renamed repo.
      if (name.toLowerCase() === "alice/old-plugin") {
        calls.push(`info ${name}`);
        return repos.get("acme-org/renamed-plugin")?.info ?? null;
      }
      return fakeSource.repoInfo(name);
    },
  }),
}));

const { db } = await import("@/lib/db/client");
const schema = await import("@/lib/db/schema");
const { createSubmission, reserveExtension } = await import("@/lib/publishing/submit");

beforeAll(seed);
beforeEach(() => {
  resetFakes();
  db.delete(schema.rateLimits).run();
});

describe("repository renames and replacements", () => {
  it("uses the canonical fullName returned by repoInfo for ref and manifest lookups", async () => {
    addRepo("acme-org/renamed-plugin", {
      info: { fullName: "acme-org/renamed-plugin", id: "repo-777", ownerId: "org-1", isPublic: true, defaultBranch: "main" },
      refs: { "v1.0.0": sha(701) },
      commits: { [sha(701)]: plainPlugin("renamed-ext", "1.0.0") },
    });

    const ext = reserveExtension("author-alice", {
      slug: "renamed-ext",
      name: "Renamed",
      description: "Test",
      type: "plugin",
      pluginType: "hook",
      host: "github.com",
      repo: "alice/old-plugin",
      repoId: "repo-777",
      subpath: "",
    });

    const { submission } = await createSubmission({
      authorId: "author-alice",
      actor: { kind: "author", id: "author-alice" },
      via: "web",
      extensionId: ext.id,
      host: "github.com",
      repo: "alice/old-plugin",
      ref: "v1.0.0",
      subpath: "",
      dryRun: false,
    });

    expect(submission.githubRepo).toBe("acme-org/renamed-plugin");
    expect(calls).toContain(`resolve acme-org/renamed-plugin v1.0.0`);
    expect(calls).toContain(`file acme-org/renamed-plugin ${sha(701)} manifest.json`);
  });

  it("refuses a submission when the repository at the registered name has a different numeric id", async () => {
    addRepo("alice/recreated-plugin", {
      info: { fullName: "alice/recreated-plugin", id: "repo-999", ownerId: "owner-alice", isPublic: true, defaultBranch: "main" },
      refs: { "v1.0.0": sha(702) },
      commits: { [sha(702)]: plainPlugin("recreated-ext", "1.0.0") },
    });

    const ext = reserveExtension("author-alice", {
      slug: "recreated-ext",
      name: "Recreated",
      description: "Test",
      type: "plugin",
      pluginType: "hook",
      host: "github.com",
      repo: "alice/recreated-plugin",
      repoId: "repo-111",
      subpath: "",
    });

    await expect(createSubmission({
      authorId: "author-alice",
      actor: { kind: "author", id: "author-alice" },
      via: "web",
      extensionId: ext.id,
      host: "github.com",
      repo: "alice/recreated-plugin",
      ref: "v1.0.0",
      subpath: "",
      dryRun: false,
    })).rejects.toMatchObject({ status: 409, code: "repo_changed" });

    expect(db.select().from(schema.submissions).where(eq(schema.submissions.extensionId, ext.id)).all()).toHaveLength(0);
  });
});
