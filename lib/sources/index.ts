// Where extension source code comes from: github.com, gitlab.com and
// codeberg.org, each behind the same small interface. Repositories must be
// public; every fetch is pinned to a commit SHA once the ref is resolved.
import { getJson, get, SourceError } from "./http";
import type { SourceHost } from "@/lib/db/schema";

export { SourceError };

export const MAX_ARCHIVE_BYTES = 100 * 1024 * 1024;
/** A comparison lists changed files with their diffs. */
const MAX_COMPARE_BYTES = 20 * 1024 * 1024;

export interface RepoInfo {
  /** Canonical owner/name as the host spells it. */
  fullName: string;
  /** Numeric ids that survive renames and deletion-and-recreation. */
  id: string;
  ownerId: string;
  isPublic: boolean;
  defaultBranch: string;
}

export interface Source {
  host: SourceHost;
  repoInfo(repo: string): Promise<RepoInfo | null>;
  /** Commit SHA for a branch, tag or SHA, or null when it doesn't exist. */
  resolveRef(repo: string, ref: string): Promise<string | null>;
  /** Commit SHA of the repository's own tag or branch of that name, or null. */
  resolveNamed(repo: string, kind: "tags" | "heads", name: string): Promise<string | null>;
  /** Whether the commit is part of the branch's history. */
  onBranch(repo: string, sha: string, branch: string): Promise<boolean>;
  archive(repo: string, sha: string): Promise<Buffer>;
  file(repo: string, sha: string, path: string, maxBytes: number): Promise<Buffer | null>;
  releaseNotes(repo: string, tag: string): Promise<string | null>;
  repoUrl(repo: string): string;
  commitUrl(repo: string, sha: string): string;
}

const SHA_RE = /^[0-9a-f]{40}$/;
const enc = (s: string) => encodeURIComponent(s);
const encPath = (p: string) => p.split("/").map(enc).join("/");

// Only a repository name, a full commit SHA and a path inside the repository
// go into a URL, so a caller can't point a request at another API path.
function repoName(host: SourceHost, repo: string): string {
  if (!isValidRepo(host, repo)) throw new SourceError(`Not a repository name: ${repo}`);
  return repo;
}
function commitSha(sha: string): string {
  if (!SHA_RE.test(sha)) throw new SourceError(`Not a commit SHA: ${sha}`);
  return sha;
}
function repoPath(path: string): string {
  if (path.split("/").some((s) => s === "" || s === "." || s === "..")) throw new SourceError(`Not a path inside the repository: ${path}`);
  return path;
}

function githubHeaders(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN;
  if (token) return { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" };
  const id = process.env.GITHUB_CLIENT_ID;
  const secret = process.env.GITHUB_CLIENT_SECRET;
  if (id && secret) return { Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString("base64")}`, Accept: "application/vnd.github+json" };
  return { Accept: "application/vnd.github+json" };
}

const github: Source = {
  host: "github.com",
  async repoInfo(repo) {
    const r = await getJson<{ id: number; full_name: string; private: boolean; visibility?: string; default_branch: string; owner: { id: number } }>(
      `https://api.github.com/repos/${repoName("github.com", repo)}`, { headers: githubHeaders() });
    if (!r) return null;
    return { fullName: r.full_name, id: String(r.id), ownerId: String(r.owner.id), isPublic: r.private === false, defaultBranch: r.default_branch };
  },
  async resolveRef(repo, ref) {
    const r = await getJson<{ sha?: string }>(`https://api.github.com/repos/${repoName("github.com", repo)}/commits/${enc(ref)}`, { headers: githubHeaders() }).catch((e) => {
      if (e instanceof SourceError && e.status === 422) return null;
      throw e;
    });
    return r?.sha && SHA_RE.test(r.sha) ? r.sha : null;
  },
  async resolveNamed(repo, kind, name) {
    return this.resolveRef(repo, `${kind}/${name}`);
  },
  async onBranch(repo, sha, branch) {
    const r = await getJson<{ status?: string }>(`https://api.github.com/repos/${repoName("github.com", repo)}/compare/${commitSha(sha)}...${enc(branch)}?per_page=1`, { headers: githubHeaders(), maxBytes: MAX_COMPARE_BYTES });
    return r?.status === "ahead" || r?.status === "identical";
  },
  async archive(repo, sha) {
    const b = await get(`https://api.github.com/repos/${repoName("github.com", repo)}/zipball/${commitSha(sha)}`, { headers: githubHeaders(), maxBytes: MAX_ARCHIVE_BYTES, timeoutMs: 120_000 });
    if (!b) throw new SourceError(`No archive for ${repo}@${sha}`);
    return b;
  },
  async file(repo, sha, path, maxBytes) {
    return get(`https://raw.githubusercontent.com/${repoName("github.com", repo)}/${commitSha(sha)}/${encPath(repoPath(path))}`, { maxBytes });
  },
  async releaseNotes(repo, tag) {
    const r = await getJson<{ body?: string | null }>(`https://api.github.com/repos/${repoName("github.com", repo)}/releases/tags/${enc(tag)}`, { headers: githubHeaders() });
    return r?.body?.trim() || null;
  },
  repoUrl: (repo) => `https://github.com/${repo}`,
  commitUrl: (repo, sha) => `https://github.com/${repo}/commit/${sha}`,
};

const gitlab: Source = {
  host: "gitlab.com",
  async repoInfo(repo) {
    const r = await getJson<{ id: number; path_with_namespace: string; visibility: string; default_branch: string; namespace: { id: number } }>(
      `https://gitlab.com/api/v4/projects/${enc(repoName("gitlab.com", repo))}`);
    if (!r) return null;
    return { fullName: r.path_with_namespace, id: String(r.id), ownerId: String(r.namespace.id), isPublic: r.visibility === "public", defaultBranch: r.default_branch };
  },
  async resolveRef(repo, ref) {
    const r = await getJson<{ id?: string }>(`https://gitlab.com/api/v4/projects/${enc(repoName("gitlab.com", repo))}/repository/commits/${enc(ref)}`);
    return r?.id && SHA_RE.test(r.id) ? r.id : null;
  },
  async resolveNamed(repo, kind, name) {
    const r = await getJson<{ commit?: { id?: string } }>(`https://gitlab.com/api/v4/projects/${enc(repoName("gitlab.com", repo))}/repository/${kind === "tags" ? "tags" : "branches"}/${enc(name)}`);
    return r?.commit?.id && SHA_RE.test(r.commit.id) ? r.commit.id : null;
  },
  async onBranch(repo, sha, branch) {
    const r = await getJson<{ id?: string }>(`https://gitlab.com/api/v4/projects/${enc(repoName("gitlab.com", repo))}/repository/merge_base?refs[]=${commitSha(sha)}&refs[]=${enc(branch)}`);
    return r?.id === sha;
  },
  async archive(repo, sha) {
    const b = await get(`https://gitlab.com/api/v4/projects/${enc(repoName("gitlab.com", repo))}/repository/archive.zip?sha=${commitSha(sha)}`, { maxBytes: MAX_ARCHIVE_BYTES, timeoutMs: 120_000 });
    if (!b) throw new SourceError(`No archive for ${repo}@${sha}`);
    return b;
  },
  async file(repo, sha, path, maxBytes) {
    return get(`https://gitlab.com/api/v4/projects/${enc(repoName("gitlab.com", repo))}/repository/files/${enc(repoPath(path))}/raw?ref=${commitSha(sha)}`, { maxBytes });
  },
  async releaseNotes(repo, tag) {
    const r = await getJson<{ description?: string | null }>(`https://gitlab.com/api/v4/projects/${enc(repoName("gitlab.com", repo))}/releases/${enc(tag)}`);
    return r?.description?.trim() || null;
  },
  repoUrl: (repo) => `https://gitlab.com/${repo}`,
  commitUrl: (repo, sha) => `https://gitlab.com/${repo}/-/commit/${sha}`,
};

const codeberg: Source = {
  host: "codeberg.org",
  async repoInfo(repo) {
    const r = await getJson<{ id: number; full_name: string; private: boolean; default_branch: string; owner: { id: number } }>(
      `https://codeberg.org/api/v1/repos/${repoName("codeberg.org", repo)}`);
    if (!r) return null;
    return { fullName: r.full_name, id: String(r.id), ownerId: String(r.owner.id), isPublic: r.private === false, defaultBranch: r.default_branch };
  },
  async resolveRef(repo, ref) {
    const r = await getJson<{ sha?: string }[]>(`https://codeberg.org/api/v1/repos/${repoName("codeberg.org", repo)}/commits?sha=${enc(ref)}&limit=1&stat=false&verification=false&files=false`);
    const sha = r?.[0]?.sha;
    // A SHA prefix also matches; insist on the full commit the caller gave.
    if (!sha || !SHA_RE.test(sha)) return null;
    if (/^[0-9a-f]{7,40}$/.test(ref) && !sha.startsWith(ref)) return null;
    return sha;
  },
  async resolveNamed(repo, kind, name) {
    const r = await getJson<{ commit?: { id?: string; sha?: string } }>(`https://codeberg.org/api/v1/repos/${repoName("codeberg.org", repo)}/${kind === "tags" ? "tags" : "branches"}/${encPath(repoPath(name))}`);
    // A tag names its commit `sha`, a branch `id`.
    const sha = kind === "tags" ? r?.commit?.sha : r?.commit?.id;
    return sha && SHA_RE.test(sha) ? sha : null;
  },
  async onBranch(repo, sha, branch) {
    // Commits the SHA has that the branch doesn't; none means it is part of it.
    const r = await getJson<{ total_commits?: number }>(`https://codeberg.org/api/v1/repos/${repoName("codeberg.org", repo)}/compare/${enc(branch)}...${commitSha(sha)}`, { maxBytes: MAX_COMPARE_BYTES });
    return r?.total_commits === 0;
  },
  async archive(repo, sha) {
    const b = await get(`https://codeberg.org/api/v1/repos/${repoName("codeberg.org", repo)}/archive/${commitSha(sha)}.zip`, { maxBytes: MAX_ARCHIVE_BYTES, timeoutMs: 120_000 });
    if (!b) throw new SourceError(`No archive for ${repo}@${sha}`);
    return b;
  },
  async file(repo, sha, path, maxBytes) {
    return get(`https://codeberg.org/api/v1/repos/${repoName("codeberg.org", repo)}/raw/${encPath(repoPath(path))}?ref=${commitSha(sha)}`, { maxBytes });
  },
  async releaseNotes(repo, tag) {
    const r = await getJson<{ body?: string | null }>(`https://codeberg.org/api/v1/repos/${repoName("codeberg.org", repo)}/releases/tags/${enc(tag)}`);
    return r?.body?.trim() || null;
  },
  repoUrl: (repo) => `https://codeberg.org/${repo}`,
  commitUrl: (repo, sha) => `https://codeberg.org/${repo}/commit/${sha}`,
};

/** What git allows as a tag or branch name (git check-ref-format). */
const BAD_REF_NAME = /[\x00-\x20\x7f~^:?*[\\]|\.\.|@\{|\/\/|^[-/.]|[/.]$|\/\.|\.lock(\/|$)/;

/**
 * The commit of one of the repository's tags or branches, given by name or as
 * refs/tags/... or refs/heads/..., or of a commit on its default branch.
 * Null for anything else.
 */
export async function resolveOwnRef(src: Source, repo: string, ref: string, defaultBranch: string): Promise<string | null> {
  const full = /^refs\/(tags|heads)\/(.+)$/.exec(ref);
  const name = full ? full[2] : ref;
  if (BAD_REF_NAME.test(name) || (!full && ref.startsWith("refs/"))) return null;
  if (full) return src.resolveNamed(repo, full[1] as "tags" | "heads", name);
  const named = (await src.resolveNamed(repo, "tags", name)) ?? (await src.resolveNamed(repo, "heads", name));
  if (named || !/^[0-9a-f]{7,40}$/.test(name)) return named;
  const sha = await src.resolveRef(repo, name);
  return sha?.startsWith(name) && (await src.onBranch(repo, sha, defaultBranch)) ? sha : null;
}

const SOURCES: Record<SourceHost, Source> = { "github.com": github, "gitlab.com": gitlab, "codeberg.org": codeberg };

export function source(host: string): Source {
  const s = SOURCES[host as SourceHost];
  if (!s) throw new SourceError(`Unsupported source host ${host}`);
  return s;
}

const SEGMENT = "[A-Za-z0-9._-]+";
const REPO_RE: Record<SourceHost, RegExp> = {
  "github.com": new RegExp(`^${SEGMENT}/${SEGMENT}$`),
  // GitLab allows nested groups.
  "gitlab.com": new RegExp(`^${SEGMENT}(?:/${SEGMENT}){1,5}$`),
  "codeberg.org": new RegExp(`^${SEGMENT}/${SEGMENT}$`),
};

export function isValidRepo(host: SourceHost, repo: string): boolean {
  return REPO_RE[host].test(repo) && !repo.split("/").some((s) => s === "." || s === "..");
}

/**
 * Parse "owner/repo" (GitHub), or a repository URL on any supported host,
 * optionally with /tree/<ref>/<subpath> (GitHub, Codeberg: /src/branch/<ref>,
 * GitLab: /-/tree/<ref>).
 */
export function parseRepoUrl(input: string): { host: SourceHost; repo: string; ref?: string; subpath?: string } | null {
  const raw = input.trim().replace(/\.git$/, "").replace(/\/+$/, "");
  if (!raw.includes("://")) {
    return isValidRepo("github.com", raw) ? { host: "github.com", repo: raw } : null;
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname as SourceHost;
  if (!(host in SOURCES)) return null;
  let parts: string[];
  try {
    parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  } catch {
    return null;
  }
  let repoParts: string[];
  let rest: string[] = [];
  if (host === "gitlab.com") {
    const dash = parts.indexOf("-");
    repoParts = dash === -1 ? parts : parts.slice(0, dash);
    if (dash !== -1 && parts[dash + 1] === "tree") rest = parts.slice(dash + 2);
  } else {
    repoParts = parts.slice(0, 2);
    if (host === "github.com" && (parts[2] === "tree" || parts[2] === "blob")) rest = parts.slice(3);
    if (host === "codeberg.org" && parts[2] === "src" && ["branch", "tag", "commit"].includes(parts[3])) rest = parts.slice(4);
  }
  const repo = repoParts.join("/").replace(/\.git$/, "");
  if (!isValidRepo(host, repo)) return null;
  const [ref, ...sub] = rest;
  return { host, repo, ...(ref ? { ref } : {}), ...(sub.length ? { subpath: sub.join("/") } : {}) };
}

/** Normalize a subpath; null when it would leave the repository. */
export function cleanSubpath(subpath: string | undefined | null): string | null {
  const s = (subpath ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!s) return "";
  if (s.split("/").some((seg) => seg === "" || seg === "." || seg === "..")) return null;
  if (!/^[A-Za-z0-9._\-/@ ]+$/.test(s) || s.length > 200) return null;
  return s;
}
