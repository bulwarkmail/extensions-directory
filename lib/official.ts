// The Bulwark organization's own plugins and themes, published by agents: reserve a new
// one, read a submission, approve or reject it. The caller is the workflow
// .github/workflows/official.yml of the directory's own repository, started
// by hand with `gh workflow run` and signed in with GitHub OIDC like a trusted
// publisher, so there is no secret to hand out. bulwarkmail/plugins has the
// command for it (scripts/directory.mjs), for themes too.
//
// What a run may do hangs on one row of agent_grants, given by a super admin.
// It acts for that person and under the same rules (lib/review.ts), and only
// on extensions of the grant's organization that GitHub Actions submitted from
// that organization's repositories. It runs out, and an admin can revoke it.
// Nothing here skips the build, the checks or the signing: only a submission
// that is waiting for review can be approved, and only by naming its bundle.
import { and, desc, eq } from "drizzle-orm";
import { db } from "./db/client";
import { agentGrants, authors, extensions, publishers, submissions } from "./db/schema";
import { hasRole, HttpError, type SessionUser } from "./auth/session";
import { Forbidden, isBanned } from "./auth/guard";
import { consumeJti, looksLikeJwt, verifyGithubToken, type GithubClaims } from "./auth/oidc";
import { audit, type Actor } from "./audit";
import { BULWARK_LOGIN, orgRole } from "./orgs";
import { validateManifest } from "./manifest";
import { grantOf } from "./webmail-compat";
import { source } from "./sources";
import { hit, LIMITS } from "./ratelimit";
import { ok, readJson, str } from "./http";
import { bearer } from "./publishing/handler";
import { reserveExtension } from "./publishing/submit";
import { submissionView } from "./publishing/view";
import { approveSubmission, rejectSubmission, type AgentDecision } from "./review";
import { stagedFiles } from "./pipeline/diff";
import { readStaged } from "./pipeline/staging";
import type { Ctx, Route } from "./api/router";

export const GRANT_ID = "official-extensions";
export const GRANT_DAYS = 180;

/** The one workflow that may use the grant: this repository's, from main, started by hand. */
export const WORKFLOW = {
  repositoryId: "1377036880", // bulwarkmail/extensions-directory
  path: ".github/workflows/official.yml",
  ref: "refs/heads/main",
  environment: "official-extensions",
};

/** Where official plugins and themes live, and the workflow there that submits them. */
export const PLUGINS = {
  type: "plugin" as const,
  repo: "bulwarkmail/plugins",
  repositoryId: "1191052237",
  workflowPath: ".github/workflows/publish.yml",
  environment: "extensions",
};
export const THEMES = { ...PLUGINS, type: "theme" as const, repo: "bulwarkmail/themes", repositoryId: "1191052400" };

interface Agent extends AgentDecision {
  org: typeof authors.$inferSelect;
  /** The super admin it acts for. */
  reviewerId: string;
}

function isOfficialWorkflow(claims: GithubClaims): boolean {
  return claims.repository_id === WORKFLOW.repositoryId
    && claims.workflow_ref === `${claims.repository}/${WORKFLOW.path}@${WORKFLOW.ref}`
    && claims.ref === WORKFLOW.ref
    && claims.environment === WORKFLOW.environment
    && claims.event_name === "workflow_dispatch"
    && claims.runner_environment === "github-hosted";
}

/**
 * The grant with its organization and giver, and why it is worth nothing
 * (null while it holds). It is worth what the person who gave it may do today.
 */
export function grantState() {
  const row = db.select().from(agentGrants).where(eq(agentGrants.id, GRANT_ID)).get();
  if (!row) return null;
  const org = db.select().from(authors).where(and(eq(authors.id, row.orgId), eq(authors.kind, "org"))).get();
  const giver = db.select().from(authors).where(eq(authors.id, row.createdBy)).get();
  const problem = row.revokedAt ? "grant_revoked" as const
    : row.expiresAt.getTime() <= Date.now() ? "grant_expired" as const
    : !org || !giver || isBanned(giver) || giver.role !== "super_admin" || orgRole(giver.id, org.id) !== "owner" ? "grant_void" as const
    : null;
  return { grant: row, org, giver, problem };
}

const PROBLEMS = {
  grant_revoked: "The right of agents to publish was revoked",
  grant_expired: "The right of agents to publish has run out; a super admin can allow it again under /admin/tokens",
  grant_void: "The person who allowed agents is no longer a super admin who owns the organization",
};

const runUrl = (claims: GithubClaims) => `https://github.com/${claims.repository}/actions/runs/${claims.run_id}`;

/** The claims of a token of the Official extensions workflow. Uses the token up. */
async function workflowClaims(request: Request): Promise<GithubClaims> {
  const credential = bearer(request);
  if (!credential || !looksLikeJwt(credential)) throw new HttpError(401, "Send the GitHub OIDC token of the Official extensions workflow", "unauthorized");
  const claims = await verifyGithubToken(credential);
  if (!isOfficialWorkflow(claims)) throw new HttpError(403, "Only the Official extensions workflow on main, started by hand, can do this", "wrong_workflow");
  consumeJti(claims);
  return claims;
}

/** The agent this run is, if the grant holds and its giver started the run. */
async function agentOf(claims: GithubClaims): Promise<Agent> {
  const state = grantState();
  if (!state) throw new HttpError(403, "Agents have no right to publish here", "no_grant");
  const { grant, org, giver, problem } = state;
  if (problem || !org || !giver) throw new HttpError(403, PROBLEMS[problem ?? "grant_void"], problem ?? "grant_void");
  if (String(org.githubId) !== claims.repository_owner_id) throw new HttpError(403, "The workflow's repository doesn't belong to the organization", "wrong_workflow");
  if (claims.actor_id !== String(giver.githubId)) throw new HttpError(403, "The workflow was started by another GitHub account than the one that allowed agents", "wrong_actor");
  await db.update(agentGrants).set({ lastUsedAt: new Date() }).where(eq(agentGrants.id, grant.id));
  return { org, reviewerId: giver.id, actor: { kind: "agent", id: grant.id }, run: runUrl(claims) };
}

/** Signs the workflow in, runs the action, and logs whatever is refused to a run of the workflow. */
const asAgent = (name: string, action: (agent: Agent, ctx: Ctx) => Promise<Response>) => async (ctx: Ctx): Promise<Response> => {
  if (ctx.request.method === "GET") hit([LIMITS.writesPerIp(ctx.ipHash)]);
  const claims = await workflowClaims(ctx.request);
  try {
    return await action(await agentOf(claims), ctx);
  } catch (err) {
    const code = err instanceof HttpError ? err.code : err instanceof Forbidden ? "forbidden" : "internal";
    await audit({ kind: "agent", id: GRANT_ID }, "agent.refused", null, { action: name, ...ctx.params, code, run: runUrl(claims), startedBy: claims.actor }, ctx.request);
    throw err;
  }
};

/** A submission by id or `slug@version` (the newest), if the organization owns its extension; else 404. */
function officialSubmission(agent: Agent, ref: string) {
  const at = ref.lastIndexOf("@");
  const which = at > 0 ? and(eq(submissions.slug, ref.slice(0, at)), eq(submissions.version, ref.slice(at + 1))) : eq(submissions.id, ref);
  const row = db.select({ s: submissions, e: extensions }).from(submissions).innerJoin(extensions, eq(extensions.id, submissions.extensionId))
    .where(and(which, eq(extensions.authorId, agent.org.id), eq(submissions.dryRun, false))).orderBy(desc(submissions.submittedAt)).get();
  if (!row) throw new HttpError(404, "No such submission of an official extension", "not_found");
  return row;
}

/** The submission, if the organization's own CI made it; a person's submission waits for a person. */
function decidable(agent: Agent, ref: string) {
  const { s } = officialSubmission(agent, ref);
  if (s.submittedVia !== "oidc" || (s.ciClaims as Record<string, unknown> | null)?.repository_owner_id !== String(agent.org.githubId)) {
    throw new HttpError(403, "Agents only decide on what the organization's own publish workflow submitted", "not_from_ci");
  }
  return s;
}

/** The manifest.json in the folder `slug` on main of one of the two repositories; null without one. */
async function manifestOnMain(agent: Agent, from: typeof PLUGINS | typeof THEMES, slug: string) {
  const src = source("github.com");
  const info = await src.repoInfo(from.repo).catch(() => null);
  if (!info) throw new HttpError(502, `Could not reach ${from.repo} on GitHub`, "source_unavailable");
  if (info.id !== from.repositoryId || info.ownerId !== String(agent.org.githubId) || !info.isPublic) {
    throw new HttpError(403, `${from.repo} is not the organization's public repository`, "wrong_repository");
  }
  const commit = await src.resolveRef(info.fullName, "main").catch(() => null);
  const raw = commit ? await src.file(info.fullName, commit, `${slug}/manifest.json`, 512 * 1024).catch(() => null) : null;
  return raw && { from, info, raw };
}

/**
 * Reserves a plugin that exists on main of bulwarkmail/plugins, or a theme on
 * main of bulwarkmail/themes, for the organization, and lets that
 * repository's publish workflow submit it. Its name and description come from
 * its manifest.json there.
 */
async function reserve(agent: Agent, slug: string, request: Request) {
  const found = await manifestOnMain(agent, PLUGINS, slug) ?? await manifestOnMain(agent, THEMES, slug);
  if (!found) throw new HttpError(400, `No ${slug}/manifest.json on main of ${PLUGINS.repo} or ${THEMES.repo}`, "no_manifest");
  const { from, info, raw } = found;
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(raw.toString("utf8"));
  } catch { /* refused below */ }
  const v = validateManifest(parsed);
  if (!v.ok) throw new HttpError(400, `${slug}/manifest.json: ${v.error}`, "bad_manifest");
  const m = v.manifest;
  if (m.slug !== slug) throw new HttpError(400, `${slug}/manifest.json has the id "${m.slug}"`, "slug_mismatch");
  if (m.type !== from.type) throw new HttpError(400, `Only ${from.type}s can be reserved from ${from.repo}`, "bad_request");
  hit([LIMITS.agentReservations]);
  const publisher = {
    provider: "github" as const, repository: info.fullName, repositoryId: info.id, repositoryOwnerId: info.ownerId,
    workflowPath: from.workflowPath, environment: from.environment, subpath: slug, allowedRefs: "tags" as const,
  };
  const { ext, row } = db.$client.transaction(() => {
    const ext = reserveExtension(agent.org.id, { slug, name: m.displayName, description: m.description, type: m.type, pluginType: m.pluginType, host: "github.com", repo: info.fullName, repoId: info.id, subpath: slug }, null);
    // The repository's licence, for a manifest that names none.
    db.update(extensions).set({ license: "AGPL-3.0" }).where(eq(extensions.id, ext.id)).run();
    const row = db.insert(publishers).values({ ...publisher, id: crypto.randomUUID(), extensionId: ext.id, createdBy: agent.reviewerId }).returning().get();
    return { ext, row };
  })();
  const details = { slug, run: agent.run, onBehalfOf: agent.reviewerId };
  await audit(agent.actor, "extension.reserve", { kind: "extension", id: ext.id }, { ...details, org: agent.org.githubLogin }, request);
  await audit(agent.actor, "publisher.add", { kind: "publisher", id: row.id }, { ...details, ...publisher }, request);
  return { slug: ext.slug, name: ext.name, status: ext.status, owner: agent.org.githubLogin, publisher };
}

/** Why, in the agent's words; kept with the decision. */
const notesOf = (body: Record<string, unknown>) => str(body.notes, "notes", { max: 10_000 })!;

export const officialRoutes: Route[] = [
  {
    method: "POST", path: "/official/extensions", auth: null,
    handler: asAgent("reserve", async (agent, { request }) => {
      const slug = str((await readJson(request)).slug, "slug", { max: 64 })!;
      if (!/^[a-z0-9][a-z0-9-]*[a-z0-9]$/.test(slug)) throw new HttpError(400, "slug must be the plugin's or theme's folder: lowercase letters, digits and dashes", "bad_request");
      return ok(await reserve(agent, slug, request), 201);
    }),
  },
  {
    // What the review page shows: `:ref` is the submission's id or slug@version.
    method: "GET", path: "/official/submissions/:ref", auth: null,
    handler: asAgent("show", async (agent, { params, request }) => {
      const { s, e } = officialSubmission(agent, params.ref);
      const files = await stagedFiles(s.artifactPath);
      await audit(agent.actor, "submission.show", { kind: "submission", id: s.id }, { slug: s.slug, version: s.version, run: agent.run }, request);
      return ok({
        ...submissionView(s, { full: true }),
        extension: { slug: e.slug, status: e.status },
        manifest: s.manifestSnapshot,
        grant: s.manifestSnapshot ? grantOf(s.manifestSnapshot) : null,
        files,
      });
    }),
  },
  {
    // The staged bundle itself, to read the code that would be published.
    method: "GET", path: "/official/submissions/:ref/bundle", auth: null,
    handler: asAgent("bundle", async (agent, { params, request }) => {
      const { s } = officialSubmission(agent, params.ref);
      const zip = s.artifactPath ? await readStaged(s.artifactPath).catch(() => null) : null;
      if (!zip) throw new HttpError(404, "No staged bundle: it was never built, or it was decided on", "not_found");
      await audit(agent.actor, "submission.bundle", { kind: "submission", id: s.id }, { slug: s.slug, version: s.version, artifactSha256: s.artifactSha256, run: agent.run }, request);
      return new Response(new Uint8Array(zip), { headers: { "Content-Type": "application/zip", "Cache-Control": "no-store" } });
    }),
  },
  {
    method: "POST", path: "/official/submissions/:ref/approve", auth: null,
    handler: asAgent("approve", async (agent, { params, request }) => {
      const body = await readJson(request);
      const notes = notesOf(body);
      if (typeof body.artifactSha256 !== "string" || !/^[0-9a-f]{64}$/.test(body.artifactSha256)) {
        throw new HttpError(400, "artifactSha256 must be the SHA-256 of the bundle you reviewed", "bad_request");
      }
      const s = decidable(agent, params.ref);
      hit([LIMITS.agentDecisions]);
      // The organization's own work: approved as its super admin would, who says so with selfReview.
      await approveSubmission(s.id, agent.reviewerId, notes, request, { selfReview: true, artifactSha256: body.artifactSha256, agent });
      return ok(submissionView(db.select().from(submissions).where(eq(submissions.id, s.id)).get()!));
    }),
  },
  {
    // A submission that never got a bundle (build_failed) is rejected with artifactSha256: null.
    method: "POST", path: "/official/submissions/:ref/reject", auth: null,
    handler: asAgent("reject", async (agent, { params, request }) => {
      const body = await readJson(request);
      const notes = notesOf(body);
      if (body.artifactSha256 !== null && (typeof body.artifactSha256 !== "string" || !/^[0-9a-f]{64}$/.test(body.artifactSha256))) {
        throw new HttpError(400, "artifactSha256 must be the SHA-256 of the bundle you reviewed, or null when there is none", "bad_request");
      }
      const s = decidable(agent, params.ref);
      hit([LIMITS.agentDecisions]);
      await rejectSubmission(s.id, agent.reviewerId, notes, request, { artifactSha256: body.artifactSha256, agent });
      return ok(submissionView(db.select().from(submissions).where(eq(submissions.id, s.id)).get()!));
    }),
  },
];

/** Gives agents the right for GRANT_DAYS from now, in the name of the super admin who asks. */
export async function allowAgents(user: SessionUser, request?: Request) {
  const org = db.select().from(authors).where(and(eq(authors.githubLogin, BULWARK_LOGIN), eq(authors.kind, "org"))).get();
  if (!hasRole(user.role, "super_admin") || !org || orgRole(user.id, org.id) !== "owner") {
    throw new HttpError(403, "Only a super admin who owns the Bulwark organization can do this", "forbidden");
  }
  const now = new Date();
  const grant = { orgId: org.id, createdBy: user.id, createdAt: now, expiresAt: new Date(now.getTime() + GRANT_DAYS * 86_400_000), revokedAt: null, revokedBy: null };
  await db.insert(agentGrants).values({ id: GRANT_ID, ...grant }).onConflictDoUpdate({ target: agentGrants.id, set: grant });
  await audit({ kind: "admin", id: user.id }, "agent.allow", { kind: "agent", id: GRANT_ID }, { org: org.githubLogin, expiresAt: grant.expiresAt.toISOString() }, request);
  return { expiresAt: grant.expiresAt };
}

export async function revokeAgents(by: Actor, request?: Request) {
  await db.update(agentGrants).set({ revokedAt: new Date(), revokedBy: by.id ?? null }).where(eq(agentGrants.id, GRANT_ID));
  await audit(by, "agent.revoke", { kind: "agent", id: GRANT_ID }, {}, request);
}
