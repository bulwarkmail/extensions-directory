// Multi-owner membership changes: demoting primary owner, banned accounts, and concurrent removals.
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";
import { db } from "@/lib/db/client";
import { authors, extensionMembers, extensions } from "@/lib/db/schema";
import { addMember, extensionOr404, removeMember } from "@/lib/lifecycle";
import { reserveExtension } from "@/lib/publishing/submit";

beforeAll(async () => {
  await seed();
  await db.insert(authors).values([
    { id: "owner-one", githubId: 5001, githubLogin: "owner-one", displayName: "Owner One" },
    { id: "owner-two", githubId: 5002, githubLogin: "owner-two", displayName: "Owner Two" },
    { id: "owner-three", githubId: 5003, githubLogin: "owner-three", displayName: "Owner Three" },
    { id: "banned-user", githubId: 5004, githubLogin: "banned-user", displayName: "Banned", banned: true, bannedAt: new Date() },
  ]);
});

describe("extension membership invariants", () => {
  it("moves primary authorId to a remaining owner when the primary owner is demoted", async () => {
    const ext = reserveExtension("owner-one", {
      slug: "co-owned-ext",
      name: "Co-Owned",
      description: "Test",
      type: "plugin",
      pluginType: "hook",
      host: "github.com",
      repo: "owner-one/co-owned",
      repoId: "repo-co-1",
      subpath: "",
    });
    const actor = { kind: "author" as const, id: "owner-one" };
    await addMember(ext, "owner-two", "owner", actor);
    await addMember(extensionOr404("co-owned-ext"), "owner-one", "maintainer", { kind: "author", id: "owner-two" });

    const after = extensionOr404("co-owned-ext");
    expect(after.authorId).toBe("owner-two");
    const owners = db.select().from(extensionMembers)
      .where(and(eq(extensionMembers.extensionId, ext.id), eq(extensionMembers.role, "owner"))).all();
    expect(owners.map((o) => o.authorId)).toEqual(["owner-two"]);
  });

  it("refuses to add a banned account as a member", async () => {
    const ext = extensionOr404("co-owned-ext");
    await expect(addMember(ext, "banned-user", "maintainer", { kind: "author", id: "owner-two" }))
      .rejects.toMatchObject({ status: 409, code: "conflict" });
  });

  it("keeps an owner when two owners remove each other from a stale extension snapshot", async () => {
    const ext = reserveExtension("owner-one", {
      slug: "race-owned-ext",
      name: "Race Owned",
      description: "Test",
      type: "plugin",
      pluginType: "hook",
      host: "github.com",
      repo: "owner-one/race-owned",
      repoId: "repo-co-2",
      subpath: "",
    });
    await addMember(ext, "owner-two", "owner", { kind: "author", id: "owner-one" });
    await addMember(ext, "owner-three", "owner", { kind: "author", id: "owner-one" });

    // Both removals receive a stale snapshot where authorId is still owner-one.
    const stale = extensionOr404("race-owned-ext");
    await removeMember(stale, "owner-one", { kind: "author", id: "owner-two" });
    const afterFirst = extensionOr404("race-owned-ext");
    const secondRemoved = afterFirst.authorId;
    await removeMember(stale, secondRemoved, { kind: "author", id: "owner-one" });

    const finalExt = db.select().from(extensions).where(eq(extensions.id, ext.id)).get()!;
    const remainingOwners = db.select().from(extensionMembers)
      .where(and(eq(extensionMembers.extensionId, ext.id), eq(extensionMembers.role, "owner"))).all();
    expect(remainingOwners).toHaveLength(1);
    expect(finalExt.authorId).toBe(remainingOwners[0].authorId);
  });
});
