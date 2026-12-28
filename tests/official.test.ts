// Agents publishing the Bulwark organization's plugins and themes (lib/official.ts). An
// approval ships code into people's webmail, so most of this file is about
// what is refused: another workflow, branch, event, environment or person, a
// grant that ended, other authors' extensions, and another bundle than the
// one that was reviewed.
import fs from "fs";
import path from "path";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { and, desc, eq } from "drizzle-orm";
import { BASE, req } from "./helpers/http";
import { signIn, signOut } from "./helpers/session";
import { addRepo, fakeSource, plainPlugin, resetFakes, sha } from "./helpers/fake-source";

vi.mock("@/lib/sources", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/sources")>()),
  source: () => fakeSource,
}));

const { db } = await import("@/lib/db/client");
const schema = await import("@/lib/db/schema");
const { setJwks, GITHUB_ISSUER } = await import("@/lib/auth/oidc");
const { router } = await import("@/lib/api/router");
const { v2Routes } = await import("@/lib/api/v2");
const { POST: PUBLISH } = await import("@/app/api/v2/publish/route");
const { createSubmission } = await import("@/lib/publishing/submit");
const { runOnce } = await import("@/lib/worker");
const { GRANT_ID, grantState, PLUGINS, THEMES, WORKFLOW } = await import("@/lib/official");

const ORG = "e1a8f4a1-9b4e-4568-afb7-d7e1cdf6afa4";
const RUN = "https://github.com/bulwarkmail/extensions-directory/actions/runs/777";
const dispatch = router(v2Routes);
let key: CryptoKey;

let n = 0;
async function sign(claims: Record<string, unknown>) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ jti: `official-${++n}`, ...claims }).setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(GITHUB_ISSUER).setAudience(BASE).setSubject("repo").setIssuedAt(now).setExpirationTime(now + 300).sign(key);
}

/** The token of the Official extensions workflow, as GitHub issues it. */
const agentToken = (over: Record<string, unknown> = {}) => sign({
  repository: "bulwarkmail/extensions-directory", repository_id: WORKFLOW.repositoryId, repository_owner: "bulwarkmail", repository_owner_id: "266882946",
  workflow_ref: "bulwarkmail/extensions-directory/.github/workflows/official.yml@refs/heads/main", ref: "refs/heads/main", ref_type: "branch", sha: sha(1),
  environment: "official-extensions", run_id: "777", run_attempt: "1", actor: "linus", actor_id: "7001", event_name: "workflow_dispatch", runner_environment: "github-hosted", ...over,
});

/** The token of the plugins repository's publish workflow. */
const publishToken = (slug: string, version: string, commit: string) => sign({
  repository: PLUGINS.repo, repository_id: PLUGINS.repositoryId, repository_owner: "bulwarkmail", repository_owner_id: "266882946",
  workflow_ref: `bulwarkmail/plugins/.github/workflows/publish.yml@refs/tags/${slug}@${version}`, ref: `refs/tags/${slug}@${version}`, ref_type: "tag", sha: commit,
  environment: "extensions", run_id: "555", run_attempt: "1", actor: "linus", actor_id: "7001", event_name: "push", runner_environment: "github-hosted",
});

async function call(method: "GET" | "POST", url: string, body?: unknown, token?: string) {
  const res = await dispatch(method)(req(`/api/v2/official${url}`, { method, body, headers: { authorization: `Bearer ${token ?? (await agentToken())}` } }));
  const json = await res.json();
  return { status: res.status, code: json.error?.code as string | undefined, data: json.data };
}

const row = (id: string) => db.select().from(schema.submissions).where(eq(schema.submissions.id, id)).get()!;
const lastAudit = (action: string) => db.select().from(schema.auditLog).where(eq(schema.auditLog.action, action)).orderBy(desc(schema.auditLog.id)).get();
const setGrant = (over: Partial<typeof schema.agentGrants.$inferInsert>) => db.update(schema.agentGrants).set(over).where(eq(schema.agentGrants.id, GRANT_ID)).run();
const repoInfo = { id: PLUGINS.repositoryId, ownerId: "266882946" } as never;

let commitNo = 700;
/** Puts a plugin on main of bulwarkmail/plugins. */
function onMain(slug: string, extra: Record<string, unknown> = {}, folder = slug) {
  const commit = sha(commitNo++);
  addRepo(PLUGINS.repo, { info: repoInfo, refs: { main: commit }, commits: { [commit]: Object.fromEntries(Object.entries(plainPlugin(slug, "1.0.0", extra)).map(([k, v]) => [`${folder}/${k}`, v])) } });
  return commit;
}
/** Reserved by the agent, submitted by the publish workflow, built. */
async function submitted(slug: string) {
  const commit = onMain(slug);
  expect((await call("POST", "/extensions", { slug })).status).toBe(201);
  const res = await PUBLISH(req("/api/v2/publish", { method: "POST", body: { subpath: slug }, headers: { authorization: `Bearer ${await publishToken(slug, "1.0.0", commit)}` } }));
  expect(res.status).toBe(202);
  while (await runOnce()) { /* build */ }
  const s = row((await res.json()).data.id);
  expect(s.status).toBe("awaiting_review");
  return s;
}
/** Submitted by a person on the website, built. */
async function submittedBy(authorId: string, slug: string) {
  const commit = sha(commitNo++);
  addRepo(`${authorId}/${slug}`, { refs: { v1: commit }, commits: { [commit]: plainPlugin(slug, "1.0.0") } });
  const { submission } = await createSubmission({ authorId, actor: { kind: "author", id: authorId }, via: "web", allowCreate: true, host: "github.com", repo: `${authorId}/${slug}`, ref: "v1", subpath: "", dryRun: false });
  while (await runOnce()) { /* build */ }
  expect(row(submission.id).status).toBe("awaiting_review");
  return row(submission.id);
}

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  key = pair.privateKey as CryptoKey;
  setJwks({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" }] });
  await db.insert(schema.authors).values([
    { id: "linus", githubId: 7001, githubLogin: "linus", displayName: "Linus", role: "super_admin" },
    { id: "pal", githubId: 7002, githubLogin: "pal", displayName: "Pal" },
    { id: "adm", githubId: 7003, githubLogin: "adm", displayName: "Adm", role: "admin" },
  ]);
  await db.insert(schema.orgMembers).values({ orgId: ORG, authorId: "linus", role: "owner" });
  await db.insert(schema.agentGrants).values({ id: GRANT_ID, orgId: ORG, createdBy: "linus", createdAt: new Date(), expiresAt: new Date() });
});

beforeEach(() => {
  signOut();
  resetFakes();
  addRepo(THEMES.repo, { info: { id: THEMES.repositoryId, ownerId: "266882946" } as never, commits: {} });
  db.delete(schema.rateLimits).run();
  db.update(schema.authors).set({ role: "super_admin", bannedAt: null }).where(eq(schema.authors.id, "linus")).run();
  setGrant({ revokedAt: null, expiresAt: new Date(Date.now() + 86_400_000) });
});

describe("from a new plugin to a published version", () => {
  it("may submit more than 30 official plugins a day; other extensions may not", async () => {
    const day = Math.floor(Date.now() / 1000 / 86400) * 86400;
    const used = (id: string, count: number) => db.insert(schema.rateLimits).values({ key: `publish-author:${id}`, windowStart: day, count }).run();
    for (const id of [ORG, "linus", "pal"]) used(id, 30);
    await submitted("busy-day");
    await expect(submittedBy("pal", "pal-busy-day")).rejects.toMatchObject({ status: 429 });
    await expect(submittedBy("linus", "own-busy-day")).rejects.toMatchObject({ status: 429 });
    db.delete(schema.rateLimits).run();
    used(ORG, 200);
    await expect(submitted("busier-day")).rejects.toThrow();
  });

  it("reserves, shows, approves and publishes, all on record as an agent", async () => {
    const s = await submitted("flights-test");
    const ext = db.select().from(schema.extensions).where(eq(schema.extensions.slug, "flights-test")).get()!;
    expect(ext).toMatchObject({ authorId: ORG, status: "pending", githubRepo: PLUGINS.repo, subpath: "flights-test", license: "AGPL-3.0" });
    expect(lastAudit("extension.reserve")).toMatchObject({ actorKind: "agent", actorId: GRANT_ID, details: { slug: "flights-test", run: RUN, onBehalfOf: "linus" } });

    const shown = await call("GET", "/submissions/flights-test%401.0.0");
    expect(shown.data).toMatchObject({ id: s.id, status: "awaiting_review", bundle: { sha256: s.artifactSha256 }, grant: { permissions: ["email:read"] }, diff: { previousVersion: null } });
    expect(shown.data.files.map((f: { name: string }) => f.name)).toContain("index.js");
    expect(lastAudit("submission.show")).toMatchObject({ actorKind: "agent", targetId: s.id });

    const approved = await call("POST", `/submissions/${s.id}/approve`, { artifactSha256: s.artifactSha256, notes: "Read all files" });
    expect(approved).toMatchObject({ status: 200, data: { status: "publishing" } });
    expect(row(s.id)).toMatchObject({ reviewedBy: "linus", reviewRun: RUN, reviewNotes: "Read all files" });
    expect(lastAudit("submission.approve")).toMatchObject({ actorKind: "agent", actorId: GRANT_ID, targetId: s.id, details: { run: RUN, onBehalfOf: "linus", artifactSha256: s.artifactSha256 } });
    while (await runOnce()) { /* publish */ }
    expect(row(s.id).status).toBe("approved");
    // Its staged files are gone then; the rest can still be read.
    expect(await call("GET", `/submissions/${s.id}`)).toMatchObject({ status: 200, data: { status: "approved", files: [] } });
    expect((await call("GET", `/submissions/${s.id}/bundle`)).status).toBe(404);
    await signIn("adm");
    const admin = async (rest: string) => (await dispatch("GET")(req(`/api/v2/admin/submissions/${s.id}${rest}`))).status;
    expect([await admin(""), await admin("/file?path=index.js")]).toEqual([200, 404]);
  });

  it("rejects with a reason", async () => {
    const s = await submitted("reject-test");
    expect((await call("POST", `/submissions/${s.id}/reject`, { artifactSha256: s.artifactSha256 })).status).toBe(400);
    expect((await call("POST", `/submissions/${s.id}/reject`, { artifactSha256: "e".repeat(64), notes: "no" })).code).toBe("bundle_changed");
    expect(row(s.id).status).toBe("awaiting_review");
    expect((await call("POST", `/submissions/${s.id}/reject`, { artifactSha256: s.artifactSha256, notes: "Sends mail away" })).status).toBe(200);
    expect(row(s.id).status).toBe("rejected");
    expect(lastAudit("submission.reject")).toMatchObject({ actorKind: "agent", details: { run: RUN } });
  });
});

describe("who may use it", () => {
  const attempt = async (token?: string) => {
    const res = await call("GET", "/submissions/nothing", undefined, token);
    return [res.status, res.code];
  };

  it("lets the workflow in (control)", async () => {
    expect(await attempt()).toEqual([404, "not_found"]);
  });

  it.each([
    ["another repository", { repository_id: PLUGINS.repositoryId }],
    ["another workflow file", { workflow_ref: "bulwarkmail/extensions-directory/.github/workflows/ci.yml@refs/heads/main" }],
    ["a workflow file of another branch", { workflow_ref: "bulwarkmail/extensions-directory/.github/workflows/official.yml@refs/heads/x" }],
    ["another branch", { ref: "refs/heads/x", workflow_ref: "bulwarkmail/extensions-directory/.github/workflows/official.yml@refs/heads/x" }],
    ["a pull request", { event_name: "pull_request" }],
    ["a push", { event_name: "push" }],
    ["no environment", { environment: undefined }],
    ["another environment", { environment: "production" }],
    ["a self-hosted runner", { runner_environment: "self-hosted" }],
    ["another owner", { repository_owner_id: "1" }],
  ])("refuses %s", async (_name, over) => {
    expect(await attempt(await agentToken(over))).toEqual([403, "wrong_workflow"]);
  });

  it.each([["another person", "7002"], ["nobody named", undefined]])("refuses a run started by %s", async (_name, actor_id) => {
    expect(await attempt(await agentToken({ actor_id, actor: "someone" }))).toEqual([403, "wrong_actor"]);
    expect(lastAudit("agent.refused")).toMatchObject({ actorKind: "agent", details: { action: "show", code: "wrong_actor", run: RUN, startedBy: "someone" } });
  });

  it("refuses the publish workflow's token, an API token and a signed-in super admin without a token", async () => {
    expect(await attempt(await publishToken("x", "1.0.0", sha(1)))).toEqual([403, "wrong_workflow"]);
    expect(await attempt("bwx_abc")).toEqual([401, "unauthorized"]);
    await signIn("linus");
    expect((await dispatch("GET")(req("/api/v2/official/submissions/nothing"))).status).toBe(401);
  });

  it("takes each token once", async () => {
    const token = await agentToken();
    expect(await attempt(token)).toEqual([404, "not_found"]);
    expect(await attempt(token)).toEqual([409, "token_reused"]);
  });

  it("opens nothing else: the workflow's token is no publisher and no session", async () => {
    const res = await PUBLISH(req("/api/v2/publish", { method: "POST", body: {}, headers: { authorization: `Bearer ${await agentToken()}` } }));
    expect(res.status).toBe(403);
    for (const p of ["/admin/submissions", "/admin/authors", "/admin/audit", "/me"]) {
      expect((await dispatch("GET")(req(`/api/v2${p}`, { headers: { authorization: `Bearer ${await agentToken()}` } }))).status).toBe(401);
    }
  });
});

describe("the grant", () => {
  /** What a run is told; the audit log and the admin page say the same. */
  const code = async () => {
    const told = (await call("GET", "/submissions/nothing")).code;
    expect(lastAudit("agent.refused")).toMatchObject({ details: { code: told, run: RUN } });
    expect(grantState()!.problem ?? "not_found").toBe(told);
    return told;
  };

  it("ends when it runs out", async () => {
    setGrant({ expiresAt: new Date(Date.now() - 1000) });
    expect(await code()).toBe("grant_expired");
  });

  it("is void once its giver is banned, no super admin, or no owner of the organization", async () => {
    db.update(schema.authors).set({ bannedAt: new Date() }).where(eq(schema.authors.id, "linus")).run();
    expect(await code()).toBe("grant_void");
    db.update(schema.authors).set({ bannedAt: null, role: "admin" }).where(eq(schema.authors.id, "linus")).run();
    expect(await code()).toBe("grant_void");
    db.update(schema.authors).set({ role: "super_admin" }).where(eq(schema.authors.id, "linus")).run();
    db.update(schema.orgMembers).set({ role: "member" }).where(eq(schema.orgMembers.authorId, "linus")).run();
    expect(await code()).toBe("grant_void");
    db.update(schema.orgMembers).set({ role: "owner" }).where(eq(schema.orgMembers.authorId, "linus")).run();
    expect(await code()).toBe("not_found");
  });

  it("is revoked by an admin and given again only by a super admin", async () => {
    const send = async (action: string) => (await dispatch("POST")(req(`/api/v2/admin/agents/${action}`, { method: "POST", body: {}, headers: { origin: new URL(BASE).origin } }))).status;
    await signIn("pal");
    expect(await send("revoke")).toBe(403);
    await signIn("adm");
    expect(await send("revoke")).toBe(200);
    expect(await code()).toBe("grant_revoked");
    expect(await send("allow")).toBe(403);
    expect(await code()).toBe("grant_revoked");
    await signIn("linus");
    expect(await send("allow")).toBe(200);
    expect(await code()).toBe("not_found");
    const grant = db.select().from(schema.agentGrants).get()!;
    expect(grant.expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 180 * 86_400_000);
  });
});

describe("what it can decide on", () => {
  it("not on another author's submission, and the refusal is on record", async () => {
    const s = await submittedBy("pal", "pals-own");
    for (const ref of [s.id, "pals-own%401.0.0"]) {
      expect((await call("GET", `/submissions/${ref}`)).status).toBe(404);
      expect((await call("GET", `/submissions/${ref}/bundle`)).status).toBe(404);
      expect((await call("POST", `/submissions/${ref}/approve`, { artifactSha256: s.artifactSha256, notes: "x" })).status).toBe(404);
      expect((await call("POST", `/submissions/${ref}/reject`, { artifactSha256: s.artifactSha256, notes: "x" })).status).toBe(404);
    }
    expect(row(s.id).status).toBe("awaiting_review");
    expect(lastAudit("agent.refused")).toMatchObject({ actorKind: "agent", actorId: GRANT_ID, details: { action: "reject", code: "not_found", run: RUN } });
  });

  it("not on a submission a person made for the organization's extension", async () => {
    const s = await submittedBy("pal", "handed-over");
    db.update(schema.extensions).set({ authorId: ORG }).where(eq(schema.extensions.slug, "handed-over")).run();
    expect((await call("GET", `/submissions/${s.id}`)).status).toBe(200);
    expect((await call("POST", `/submissions/${s.id}/approve`, { artifactSha256: s.artifactSha256, notes: "x" })).code).toBe("not_from_ci");
    expect((await call("POST", `/submissions/${s.id}/reject`, { artifactSha256: s.artifactSha256, notes: "x" })).code).toBe("not_from_ci");
    // Nor when the CI that submitted it belongs to someone else.
    db.update(schema.submissions).set({ submittedVia: "oidc", ciClaims: { repository_owner_id: "7002" } }).where(eq(schema.submissions.id, s.id)).run();
    expect((await call("POST", `/submissions/${s.id}/approve`, { artifactSha256: s.artifactSha256, notes: "x" })).code).toBe("not_from_ci");
    expect(row(s.id).status).toBe("awaiting_review");
  });

  it("only on the bundle that was reviewed, and with notes", async () => {
    const s = await submitted("pinned-test");
    const approve = (body: Record<string, unknown>) => call("POST", `/submissions/${s.id}/approve`, body);
    expect((await approve({ notes: "x" })).status).toBe(400);
    expect((await approve({ artifactSha256: s.artifactSha256 })).status).toBe(400);
    db.update(schema.submissions).set({ artifactSha256: "e".repeat(64) }).where(eq(schema.submissions.id, s.id)).run();
    expect((await approve({ artifactSha256: s.artifactSha256, notes: "x" })).code).toBe("bundle_changed");
    expect(row(s.id).status).toBe("awaiting_review");
  });

  it.each(["queued", "building", "blocked", "build_failed", "rejected", "withdrawn"] as const)("never approves a submission that is %s", async (status) => {
    const s = await submitted(`state-${status.replace("_", "-")}`);
    db.update(schema.submissions).set({ status }).where(eq(schema.submissions.id, s.id)).run();
    expect((await call("POST", `/submissions/${s.id}/approve`, { artifactSha256: s.artifactSha256, notes: "x" })).status).toBe(409);
    expect(row(s.id).status).toBe(status);
  });

  it("not on a suspended extension", async () => {
    const s = await submitted("suspended-test");
    db.update(schema.extensions).set({ status: "suspended" }).where(eq(schema.extensions.slug, "suspended-test")).run();
    expect((await call("POST", `/submissions/${s.id}/approve`, { artifactSha256: s.artifactSha256, notes: "x" })).code).toBe("not_allowed");
    expect(row(s.id).status).toBe("awaiting_review");
  });
});

describe("reserving", () => {
  const extension = (slug: string) => db.select().from(schema.extensions).where(eq(schema.extensions.slug, slug)).get();

  it("trusts the plugins repository's publish workflow and nothing else", async () => {
    onMain("res-ok");
    expect((await call("POST", "/extensions", { slug: "res-ok" })).status).toBe(201);
    expect(db.select().from(schema.publishers).where(eq(schema.publishers.extensionId, extension("res-ok")!.id)).all()).toEqual([expect.objectContaining({
      repositoryId: PLUGINS.repositoryId, repositoryOwnerId: "266882946", workflowPath: ".github/workflows/publish.yml", environment: "extensions", subpath: "res-ok", allowedRefs: "tags", createdBy: "linus",
    })]);
  });

  it("takes a theme from the themes repository, and trusts only that one's workflow", async () => {
    const commit = sha(commitNo++);
    onMain("other");
    const themes = (files: Record<string, unknown>) => addRepo(THEMES.repo, { info: { id: THEMES.repositoryId, ownerId: "266882946" } as never, refs: { main: commit }, commits: { [commit]: files as never } });
    themes({ "res-theme/manifest.json": JSON.stringify({ id: "res-theme", name: "Res", version: "1.0.0", author: "B", description: "D", type: "theme", variants: ["light"] }) });
    expect((await call("POST", "/extensions", { slug: "res-theme" })).status).toBe(201);
    const ext = extension("res-theme")!;
    expect(ext).toMatchObject({ authorId: ORG, type: "theme", pluginType: null, githubRepo: THEMES.repo, subpath: "res-theme" });
    expect(db.select().from(schema.publishers).where(eq(schema.publishers.extensionId, ext.id)).all()).toEqual([expect.objectContaining({
      repositoryId: THEMES.repositoryId, workflowPath: ".github/workflows/publish.yml", environment: "extensions", subpath: "res-theme", allowedRefs: "tags",
    })]);
    themes(Object.fromEntries(Object.entries(plainPlugin("res-hidden", "1.0.0")).map(([k, v]) => [`res-hidden/${k}`, v])));
    expect((await call("POST", "/extensions", { slug: "res-hidden" })).code).toBe("bad_request");
  });

  it("leaves a taken name with its owner", async () => {
    await submittedBy("pal", "res-taken");
    onMain("res-taken");
    expect((await call("POST", "/extensions", { slug: "res-taken" })).code).toBe("slug_taken");
    const ext = extension("res-taken")!;
    expect(ext.authorId).toBe("pal");
    expect(db.select().from(schema.publishers).where(eq(schema.publishers.extensionId, ext.id)).all()).toEqual([]);
  });

  it.each([
    ["isn't on main", () => onMain("other"), "no_manifest"],
    ["has another id in its manifest", () => onMain("someone-elses", {}, "res-bad"), "slug_mismatch"],
    ["is a theme", () => onMain("res-bad", { type: "theme" }), "bad_request"],
    ["sits in a repository that was replaced", () => { onMain("res-bad"); addRepo(PLUGINS.repo, { info: { id: "5", ownerId: "266882946" } as never, commits: {} }); }, "wrong_repository"],
  ])("refuses a plugin that %s", async (_name, setup, code) => {
    setup();
    expect((await call("POST", "/extensions", { slug: "res-bad" })).code).toBe(code);
    expect(extension("res-bad")).toBeUndefined();
  });

  it.each(["../x", "a/b", "X", ""])("refuses %j as a folder", async (slug) => {
    expect((await call("POST", "/extensions", { slug })).status).toBe(400);
  });
});

describe("the workflow file", () => {
  // What the directory trusts and what the file says have to stay in step.
  it("is the one the directory trusts", () => {
    const yml = fs.readFileSync(path.join(import.meta.dirname, "..", WORKFLOW.path), "utf8");
    expect(yml).toMatch(/^on:\n {2}workflow_dispatch:\n/m);
    expect(yml).toContain(`environment: ${WORKFLOW.environment}\n`);
    // Inputs reach the script as environment variables, never as part of a command.
    expect(yml.replace(/\r/g, "").split("\n").filter((l) => /^\s+(- )?run:/.test(l) && l.includes("${{"))).toEqual([]);
  });
});

it("0010 gives the first grant to rathlinus only where he owns the organization", async () => {
  const sql = fs.readFileSync(path.join(import.meta.dirname, "..", "drizzle/migrations/0010_agent_grants.sql"), "utf8").split("--> statement-breakpoint")[2];
  db.delete(schema.agentGrants).run();
  db.$client.exec(sql);
  expect(db.select().from(schema.agentGrants).all()).toEqual([]);
  await db.insert(schema.authors).values({ id: "b99d8e35-0a4a-49da-b768-689c7125bd3c", githubId: 139418639, githubLogin: "rathlinus", displayName: "Linus Rath", role: "super_admin" });
  await db.insert(schema.orgMembers).values({ orgId: ORG, authorId: "b99d8e35-0a4a-49da-b768-689c7125bd3c", role: "owner" });
  db.$client.exec(sql);
  const grant = db.select().from(schema.agentGrants).where(and(eq(schema.agentGrants.id, GRANT_ID), eq(schema.agentGrants.orgId, ORG))).get()!;
  expect(Math.round((grant.expiresAt.getTime() - Date.now()) / 86_400_000)).toBe(180);
});
