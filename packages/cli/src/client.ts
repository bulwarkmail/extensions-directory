// The publishing client shared by the CLI and the GitHub Action. Plain
// fetch, no dependencies. Talks to /api/v2/publish, /publish/dry-run and
// /submissions/{id}.

export const DEFAULT_DIRECTORY = "https://extensions.bulwarkmail.org";

export interface Submission {
  id: string;
  slug: string | null;
  version: string | null;
  status: string;
  dryRun: boolean;
  error: string | null;
  url: string;
  statusUrl: string;
  pollToken?: string;
  source: { host: string; repo: string; ref: string; commit: string | null; subpath: string };
  checks: {
    webmail: { ok: boolean; errors: string[]; warnings: string[]; version: string | null } | null;
    scan: { findings: { severity: string; rule: string; message: string; file?: string; line?: number }[] } | null;
  };
  buildLog?: string | null;
}

export class PublishError extends Error {
  constructor(message: string, readonly status?: number, readonly code?: string, readonly retryAfterMs?: number) {
    super(message);
  }
}

/** Statuses after which nothing changes without a person. */
export const SETTLED = new Set(["awaiting_review", "publishing", "approved", "rejected", "withdrawn", "build_failed", "blocked", "dry_run_passed", "dry_run_failed"]);
export const FAILED = new Set(["build_failed", "blocked", "dry_run_failed", "rejected"]);

const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRY_AFTER_MS = 120_000;

function parseRetryAfterMs(header: string | null): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1000, MAX_RETRY_AFTER_MS);
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), MAX_RETRY_AFTER_MS);
  return undefined;
}

export function normalizeDirectoryUrl(raw?: string): string {
  const input = (raw || DEFAULT_DIRECTORY).trim();
  let parsed: URL;
  try {
    parsed = new URL(input);
  } catch {
    throw new PublishError(`Invalid directory URL "${input}": expected an http:// or https:// URL`, undefined, "invalid_input");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PublishError(`Invalid directory URL "${input}": protocol must be http: or https:`, undefined, "invalid_input");
  }
  return input.replace(/\/+$/, "");
}

/** One request with its JSON answer (null when it isn't JSON), all of it within the time. */
async function fetchJson(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<{ res: Response; body: unknown }> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: init.signal ?? ac.signal });
    const text = await res.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // An error page of a proxy: the status says enough.
    }
    return { res, body };
  } catch (err) {
    if (ac.signal.aborted) throw new PublishError(`Request timed out after ${Math.round(timeoutMs / 1000)}s`, undefined, "timeout");
    throw new PublishError(`Network error calling ${url}: ${err instanceof Error ? err.message : String(err)}`, undefined, "network_error");
  } finally {
    clearTimeout(timer);
  }
}

async function call<T>(url: string, init: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<T> {
  const answer = await fetchJson(url, { ...init, headers: { "Content-Type": "application/json", "User-Agent": "bulwarkmail-extension-cli", ...init.headers } }, timeoutMs);
  const { res } = answer;
  const body = answer.body as { data?: T; error?: { code?: string; message?: string } } | null;
  if (!res.ok) {
    throw new PublishError(
      body?.error?.message ?? `${res.status} ${res.statusText}`,
      res.status,
      body?.error?.code,
      parseRetryAfterMs(res.headers.get("retry-after")),
    );
  }
  if (!body || typeof body !== "object" || body.data === undefined || body.data === null) {
    throw new PublishError(`Unexpected response from directory (${res.status}): expected JSON with a data field`, res.status, "bad_response");
  }
  return body.data;
}

/** A GitHub Actions OIDC token for the directory, when running in a job with id-token: write. */
export async function githubOidcToken(audience: string, opts: { maxRetries?: number } = {}): Promise<string | null> {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) return null;
  const reqUrl = `${url}${url.includes("?") ? "&" : "?"}audience=${encodeURIComponent(audience)}`;
  const maxRetries = opts.maxRetries ?? 2;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const { res, body: answer } = await fetchJson(reqUrl, { headers: { Authorization: `Bearer ${bearer}` } });
    if (res.ok) {
      const body = answer as { value?: string } | null;
      if (!body || typeof body.value !== "string" || !body.value) throw new PublishError("GitHub returned no OIDC token");
      return body.value;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < maxRetries) {
      const waitMs = parseRetryAfterMs(res.headers.get("retry-after")) ?? (attempt + 1) * 1000;
      await new Promise((r) => setTimeout(r, waitMs));
      continue;
    }
    if (res.status === 401 || res.status === 403) {
      throw new PublishError(`Could not get an OIDC token from GitHub (${res.status}). Does the job have "permissions: id-token: write"?`, res.status, "oidc_forbidden");
    }
    throw new PublishError(`Could not get an OIDC token from GitHub (${res.status})`, res.status, "oidc_failed", parseRetryAfterMs(res.headers.get("retry-after")));
  }
  throw new PublishError("Could not get an OIDC token from GitHub");
}

export interface PublishOptions {
  directory?: string;
  /** bwx_ API token; when missing, GitHub OIDC is used. */
  token?: string | null;
  slug?: string;
  ref?: string;
  subpath?: string;
  dryRun?: boolean;
}

export async function submit(opts: PublishOptions): Promise<Submission> {
  const directory = normalizeDirectoryUrl(opts.directory);
  let credential = opts.token || null;
  if (!credential) credential = await githubOidcToken(new URL(directory).origin);
  if (!credential) throw new PublishError("No credentials: set BULWARK_EXTENSIONS_TOKEN, or run in GitHub Actions with id-token: write and a trusted publisher set up.");
  const body: Record<string, string> = {};
  if (opts.slug) body.slug = opts.slug;
  if (opts.ref) body.ref = opts.ref;
  if (opts.subpath !== undefined && opts.subpath !== "") body.subpath = opts.subpath;
  return call<Submission>(`${directory}/api/v2/publish${opts.dryRun ? "/dry-run" : ""}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${credential}` },
    body: JSON.stringify(body),
  });
}

export async function status(statusUrl: string, credential: string): Promise<Submission> {
  return call<Submission>(statusUrl, { headers: { Authorization: `Bearer ${credential}` } });
}

function isTransientPollError(err: unknown): err is PublishError {
  return err instanceof PublishError && (err.status === undefined || err.status === 429 || err.status >= 500);
}

/** Poll until the build and checks are done (or the time is up). */
export async function waitFor(sub: Submission, credential: string, opts: { timeoutMs?: number; maxTransientErrors?: number; onUpdate?: (s: Submission) => void } = {}): Promise<Submission> {
  const deadline = Date.now() + (opts.timeoutMs ?? 20 * 60_000);
  const maxErrors = opts.maxTransientErrors ?? 5;
  let current = sub;
  let delay = 3000;
  let errors = 0;
  while (!SETTLED.has(current.status)) {
    if (Date.now() > deadline) throw new PublishError(`Still ${current.status} after waiting; follow it at ${current.url}`);
    await new Promise((r) => setTimeout(r, Math.min(delay, Math.max(0, deadline - Date.now()))));
    try {
      current = await status(current.statusUrl, credential);
      errors = 0;
      delay = Math.min(delay * 1.5, 30_000);
      opts.onUpdate?.(current);
    } catch (err) {
      if (!isTransientPollError(err) || ++errors > maxErrors || Date.now() >= deadline) throw err;
      delay = err.retryAfterMs !== undefined ? Math.max(err.retryAfterMs, 1000) : Math.min(delay * 1.5, 30_000);
    }
  }
  return current;
}

export function describe(s: Submission): string {
  const lines = [`${s.slug} ${s.version ?? ""}: ${s.status.replace(/_/g, " ")}${s.dryRun ? " (dry run)" : ""}`, `  ${s.url}`];
  if (s.source?.commit) lines.push(`  built from ${s.source.repo}@${s.source.commit.slice(0, 12)}${s.source.subpath ? ` (${s.source.subpath})` : ""}`);
  if (s.error) lines.push(...s.error.split("\n").map((l) => `  ! ${l}`));
  for (const e of s.checks?.webmail?.errors ?? []) lines.push(`  ! webmail would refuse it: ${e}`);
  for (const f of s.checks?.scan?.findings ?? []) lines.push(`  ${f.severity === "block" ? "!" : "-"} ${f.rule}: ${f.message}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`);
  return lines.join("\n");
}
