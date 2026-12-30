// Review decisions. Each is a compare-and-set on the submission status, so
// two reviewers can't both decide, and a decision on a stale page fails.
//
// Nobody approves their own work: not the submitter of a version or the
// proposer of a text change, and not a maintainer of the extension (directly
// or through the organization that owns it). A super admin may, by sending
// `selfReview: true`, so a directory run by one person keeps working; the
// audit log records it.
import { and, eq, inArray, isNull } from "drizzle-orm";
import { db } from "./db/client";
import { directoryAdmins, submissions, textChanges } from "./db/schema";
import { HttpError } from "./auth/session";
import { assertActorAllowed, Forbidden, loadAuthor, memberRole } from "./auth/guard";
import { audit, type Actor } from "./audit";
import { queueNotification } from "./notify";
import { clearStaging } from "./pipeline/staging";
import { decideTextChange } from "./lifecycle";

/** Whether `reviewerId` wrote it (`authorId`) or maintains the extension. */
export async function isOwnWork(reviewerId: string, authorId: string | null, extensionId: string | null): Promise<boolean> {
  if (authorId === reviewerId) return true;
  return !!extensionId && !!(await memberRole(reviewerId, extensionId));
}

/**
 * Refuses (403) an approval of the reviewer's own work, unless a super admin
 * asks for it with `selfReview`. Returns whether it is their own work.
 */
async function assertMayApprove(reviewerId: string, authorId: string | null, extensionId: string | null, selfReview: boolean): Promise<boolean> {
  if (!(await isOwnWork(reviewerId, authorId, extensionId))) return false;
  const reviewer = await loadAuthor(reviewerId);
  if (reviewer?.role === "super_admin" && selfReview) return true;
  throw new HttpError(403, reviewer?.role === "super_admin"
    ? "You wrote this or maintain this extension. Send selfReview: true to approve it yourself, or leave it to another reviewer."
    : "You wrote this or maintain this extension, so another reviewer has to approve it.", "self_review");
}

/** An agent deciding for `reviewerId` (lib/official.ts); the audit log names the agent and its workflow run. */
export interface AgentDecision {
  actor: Actor;
  run: string;
}

function auditReview(reviewerId: string, agent: AgentDecision | undefined, action: string, id: string, details: Record<string, unknown>, request?: Request) {
  return audit(agent?.actor ?? { kind: "admin", id: reviewerId }, action, { kind: "submission", id }, agent ? { ...details, run: agent.run, onBehalfOf: reviewerId } : details, request);
}

function legacyReviewerId(authorId: string): string | null {
  // Older rows reference directory_admins; keep filling it where we can.
  return db.select({ id: directoryAdmins.id }).from(directoryAdmins).where(eq(directoryAdmins.authorId, authorId)).get()?.id ?? null;
}

function get(id: string) {
  const s = db.select().from(submissions).where(eq(submissions.id, id)).get();
  if (!s) throw new HttpError(404, "Submission not found", "not_found");
  return s;
}

const BUNDLE_CHANGED = "This submission was built again since the review page was loaded, so its bundle is not the one you reviewed. Open it again and review the new build.";

/**
 * Approve a submission. `artifactSha256` is the hash of the staged bundle the
 * reviewer saw (the review page and the API route always send it); when the
 * submission was built again with other bytes since, the approval is refused.
 */
export async function approveSubmission(id: string, reviewerId: string, notes: string | null, request?: Request, opts: { selfReview?: boolean; artifactSha256?: string; agent?: AgentDecision } = {}) {
  const sub = get(id);
  if (sub.dryRun) throw new HttpError(400, "A dry run can't be approved", "dry_run");
  const selfReview = await assertMayApprove(reviewerId, sub.authorId, sub.extensionId, opts.selfReview === true);
  if (opts.artifactSha256 !== undefined && opts.artifactSha256 !== sub.artifactSha256) throw new HttpError(409, BUNDLE_CHANGED, "bundle_changed");
  try {
    await assertActorAllowed(sub.authorId, sub.extensionId);
  } catch (err) {
    if (err instanceof Forbidden) throw new HttpError(409, `Can't approve: ${err.message}. Reject it instead.`, "not_allowed");
    throw err;
  }
  const res = db.update(submissions)
    .set({ status: "publishing", attempts: 0, reviewedBy: reviewerId, reviewerId: legacyReviewerId(reviewerId), reviewRun: opts.agent?.run ?? null, reviewNotes: notes, reviewedAt: new Date(), claimedAt: null, error: null })
    .where(and(eq(submissions.id, id), eq(submissions.status, "awaiting_review"),
      opts.artifactSha256 !== undefined ? eq(submissions.artifactSha256, opts.artifactSha256) : undefined)).run();
  if (res.changes !== 1) {
    const now = get(id);
    if (now.status === "awaiting_review" && opts.artifactSha256 !== undefined && now.artifactSha256 !== opts.artifactSha256) throw new HttpError(409, BUNDLE_CHANGED, "bundle_changed");
    throw new HttpError(409, `Submission is ${now.status}, not waiting for review`, "conflict");
  }
  await auditReview(reviewerId, opts.agent, "submission.approve", id, { slug: sub.slug, version: sub.version, selfReview, ...(opts.agent ? { artifactSha256: sub.artifactSha256 } : {}) }, request);
}

/** A reviewer's decision on a text change; an approval is refused for the reviewer's own work as above. */
export async function decideTextChangeAsReviewer(id: string, approve: boolean, reviewerId: string, notes: string | null, request?: Request, opts: { selfReview?: boolean } = {}) {
  const tc = db.select().from(textChanges).where(eq(textChanges.id, id)).get();
  if (!tc) throw new HttpError(404, "Change not found", "not_found");
  const selfReview = approve ? await assertMayApprove(reviewerId, tc.proposedBy, tc.extensionId, opts.selfReview === true) : false;
  await decideTextChange(id, approve, reviewerId, notes, request);
  if (selfReview) await audit({ kind: "admin", id: reviewerId }, "text_change.self_review", { kind: "text_change", id }, { field: tc.field }, request);
}

/** Reject a submission. With `artifactSha256` (null: it was never built), only while that is still its bundle. */
export async function rejectSubmission(id: string, reviewerId: string, notes: string, request?: Request, opts: { artifactSha256?: string | null; agent?: AgentDecision } = {}) {
  if (!notes.trim()) throw new HttpError(400, "Say why, so the author can fix it", "notes_required");
  const sub = get(id);
  const sameBundle = opts.artifactSha256 === undefined ? undefined
    : opts.artifactSha256 === null ? isNull(submissions.artifactSha256) : eq(submissions.artifactSha256, opts.artifactSha256);
  if (opts.artifactSha256 !== undefined && opts.artifactSha256 !== sub.artifactSha256) throw new HttpError(409, BUNDLE_CHANGED, "bundle_changed");
  const res = db.update(submissions)
    .set({ status: "rejected", reviewedBy: reviewerId, reviewerId: legacyReviewerId(reviewerId), reviewRun: opts.agent?.run ?? null, reviewNotes: notes, reviewedAt: new Date(), finishedAt: new Date() })
    .where(and(eq(submissions.id, id), inArray(submissions.status, ["awaiting_review", "queued", "build_failed", "blocked"]), eq(submissions.dryRun, false), sameBundle)).run();
  if (res.changes !== 1) throw new HttpError(409, `Submission is ${sub.status} and can't be rejected`, "conflict");
  await auditReview(reviewerId, opts.agent, "submission.reject", id, { slug: sub.slug, version: sub.version, notes }, request);
  await queueNotification(sub.authorId, "submission.rejected", { submissionId: id, slug: sub.slug, version: sub.version, notes });
  await clearStaging(id).catch(() => {});
}

/** Build again from the same commit (e.g. after a build machine problem). */
export async function rebuildSubmission(id: string, actor: Actor, request?: Request) {
  const sub = get(id);
  const res = db.update(submissions).set({ status: "queued", attempts: 0, claimedAt: null, error: null, finishedAt: null })
    .where(and(eq(submissions.id, id), inArray(submissions.status, ["build_failed", "awaiting_review", "blocked"]))).run();
  if (res.changes !== 1) throw new HttpError(409, `Submission is ${sub.status} and can't be rebuilt`, "conflict");
  await audit(actor, "submission.rebuild", { kind: "submission", id }, {}, request);
}

export async function withdrawSubmission(id: string, actor: Actor, request?: Request) {
  const sub = get(id);
  const res = db.update(submissions).set({ status: "withdrawn", finishedAt: new Date() })
    .where(and(eq(submissions.id, id), inArray(submissions.status, ["queued", "awaiting_review", "build_failed", "blocked"]))).run();
  if (res.changes !== 1) throw new HttpError(409, `Submission is ${sub.status} and can't be withdrawn`, "conflict");
  await audit(actor, "submission.withdraw", { kind: "submission", id }, {}, request);
  await clearStaging(id).catch(() => {});
}
