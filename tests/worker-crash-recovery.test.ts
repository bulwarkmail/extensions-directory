// Worker lease recovery after crashes during build and publish.
import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";
import { db } from "@/lib/db/client";
import { authors, notifications, submissions } from "@/lib/db/schema";
import { approveSubmission } from "@/lib/review";
import { recoverLeases } from "@/lib/worker";

beforeAll(async () => {
  await seed();
  await db.insert(authors).values({ id: "staff-recover", githubId: 4001, githubLogin: "staff-recover", displayName: "Staff", role: "admin" });
});

const staleDate = () => new Date(Date.now() - 30 * 60_000);

function insertSub(overrides: Partial<typeof submissions.$inferInsert>) {
  return db.insert(submissions).values({
    extensionId: "ext-jitsi",
    authorId: "author-alice",
    type: "new_version",
    githubRepo: "alice/jitsi",
    githubTag: "v9.0.0",
    subpath: "",
    sourceHost: "github.com",
    sourceCommit: "a".repeat(40),
    slug: "jitsi-meet",
    version: "9.0.0",
    status: "building",
    dryRun: false,
    attempts: 2,
    claimedAt: staleDate(),
    ...overrides,
  }).returning().get();
}

describe("recoverLeases", () => {
  it("marks twice-crashed dry runs dry_run_failed and notifies on real build crashes", async () => {
    const dry = insertSub({ version: "9.0.1", dryRun: true, status: "building", attempts: 2 });
    const real = insertSub({ version: "9.0.2", dryRun: false, status: "building", attempts: 2 });

    await recoverLeases();

    const dryAfter = db.select().from(submissions).where(eq(submissions.id, dry.id)).get()!;
    const realAfter = db.select().from(submissions).where(eq(submissions.id, real.id)).get()!;
    expect(dryAfter.status).toBe("dry_run_failed");
    expect(realAfter.status).toBe("build_failed");

    const queued = db.select().from(notifications)
      .where(and(eq(notifications.authorId, "author-alice"), eq(notifications.kind, "submission.build_failed"))).all();
    expect(queued.some((n) => (n.payload as { submissionId?: string })?.submissionId === real.id)).toBe(true);
    expect(queued.some((n) => (n.payload as { submissionId?: string })?.submissionId === dry.id)).toBe(false);
  });

  it("resets attempts on approval and returns twice-crashed publishes to awaiting_review", async () => {
    const built = insertSub({
      version: "9.0.3",
      status: "awaiting_review",
      attempts: 2,
      claimedAt: null,
      artifactSha256: "b".repeat(64),
    });

    await approveSubmission(built.id, "staff-recover", "ok", undefined, { artifactSha256: "b".repeat(64) });
    const approved = db.select().from(submissions).where(eq(submissions.id, built.id)).get()!;
    expect(approved.status).toBe("publishing");
    expect(approved.attempts).toBe(0);

    // First publish crash: release the stale lease for one retry.
    db.update(submissions).set({ attempts: 1, claimedAt: staleDate() }).where(eq(submissions.id, built.id)).run();
    await recoverLeases();
    const afterFirst = db.select().from(submissions).where(eq(submissions.id, built.id)).get()!;
    expect(afterFirst.status).toBe("publishing");
    expect(afterFirst.claimedAt).toBeNull();

    // Second publish crash: return to review instead of retrying forever.
    db.update(submissions).set({ attempts: 2, claimedAt: staleDate() }).where(eq(submissions.id, built.id)).run();
    await recoverLeases();
    const afterSecond = db.select().from(submissions).where(eq(submissions.id, built.id)).get()!;
    expect(afterSecond.status).toBe("awaiting_review");
    expect(afterSecond.error).toContain("Publishing failed");
  });
});
