// Text-change lifecycle: undeprecation withdraws pending deprecation messages,
// and changelog edits require a version belonging to the extension.
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";
import { db } from "@/lib/db/client";
import { authors, textChanges } from "@/lib/db/schema";
import { decideTextChange, deprecate, extensionOr404, proposeTextChange, undeprecate } from "@/lib/lifecycle";

beforeAll(async () => {
  await seed();
  await db.insert(authors).values({ id: "staff-tc", githubId: 5101, githubLogin: "staff-tc", displayName: "Staff TC", role: "admin" });
});

describe("text change edge cases", () => {
  it("withdraws pending deprecation_message changes when undeprecating", async () => {
    const ext = extensionOr404("jitsi-meet");
    const actor = { kind: "author" as const, id: "author-alice" };
    await deprecate(ext, "Moving elsewhere", null, actor);
    const pending = db.select().from(textChanges)
      .where(and(eq(textChanges.extensionId, ext.id), eq(textChanges.field, "deprecation_message"), eq(textChanges.status, "pending"))).all();
    expect(pending).toHaveLength(1);

    await undeprecate(extensionOr404("jitsi-meet"), actor);
    await expect(decideTextChange(pending[0].id, true, "staff-tc", null)).rejects.toMatchObject({ status: 409, code: "conflict" });
    expect(extensionOr404("jitsi-meet").deprecationMessage).toBeNull();
  });

  it("rejects changelog proposals without a matching versionId on the extension", async () => {
    const ext = extensionOr404("jitsi-meet");
    const actor = { kind: "author" as const, id: "author-alice" };
    await expect(proposeTextChange(ext, "changelog", "notes", null, actor))
      .rejects.toMatchObject({ status: 400, code: "bad_request" });
    await expect(proposeTextChange(ext, "changelog", "notes", "nonexistent-version-id", actor))
      .rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});
