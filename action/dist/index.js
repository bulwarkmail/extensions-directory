"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));

// action/src/main.ts
var import_fs = __toESM(require("fs"));

// packages/cli/src/client.ts
var DEFAULT_DIRECTORY = "https://extensions.bulwarkmail.org";
var PublishError = class extends Error {
  constructor(message, status2, code, retryAfterMs) {
    super(message);
    this.status = status2;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
};
var SETTLED = /* @__PURE__ */ new Set(["awaiting_review", "publishing", "approved", "rejected", "withdrawn", "build_failed", "blocked", "dry_run_passed", "dry_run_failed"]);
var FAILED = /* @__PURE__ */ new Set(["build_failed", "blocked", "dry_run_failed", "rejected"]);
var REQUEST_TIMEOUT_MS = 3e4;
var MAX_RETRY_AFTER_MS = 12e4;
function parseRetryAfterMs(header) {
  if (!header) return void 0;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) return Math.min(Number(trimmed) * 1e3, MAX_RETRY_AFTER_MS);
  const at = Date.parse(trimmed);
  if (Number.isFinite(at)) return Math.min(Math.max(0, at - Date.now()), MAX_RETRY_AFTER_MS);
  return void 0;
}
function normalizeDirectoryUrl(raw) {
  const input2 = (raw || DEFAULT_DIRECTORY).trim();
  let parsed;
  try {
    parsed = new URL(input2);
  } catch {
    throw new PublishError(`Invalid directory URL "${input2}": expected an http:// or https:// URL`, void 0, "invalid_input");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new PublishError(`Invalid directory URL "${input2}": protocol must be http: or https:`, void 0, "invalid_input");
  }
  return input2.replace(/\/+$/, "");
}
async function fetchJson(url, init, timeoutMs = REQUEST_TIMEOUT_MS) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(url, { ...init, signal: init.signal ?? ac.signal });
    const text = await res.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch {
    }
    return { res, body };
  } catch (err) {
    if (ac.signal.aborted) throw new PublishError(`Request timed out after ${Math.round(timeoutMs / 1e3)}s`, void 0, "timeout");
    throw new PublishError(`Network error calling ${url}: ${err instanceof Error ? err.message : String(err)}`, void 0, "network_error");
  } finally {
    clearTimeout(timer);
  }
}
async function call(url, init, timeoutMs = REQUEST_TIMEOUT_MS) {
  const answer = await fetchJson(url, { ...init, headers: { "Content-Type": "application/json", "User-Agent": "bulwarkmail-extension-cli", ...init.headers } }, timeoutMs);
  const { res } = answer;
  const body = answer.body;
  if (!res.ok) {
    throw new PublishError(
      body?.error?.message ?? `${res.status} ${res.statusText}`,
      res.status,
      body?.error?.code,
      parseRetryAfterMs(res.headers.get("retry-after"))
    );
  }
  if (!body || typeof body !== "object" || body.data === void 0 || body.data === null) {
    throw new PublishError(`Unexpected response from directory (${res.status}): expected JSON with a data field`, res.status, "bad_response");
  }
  return body.data;
}
async function githubOidcToken(audience, opts = {}) {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) return null;
  const reqUrl = `${url}${url.includes("?") ? "&" : "?"}audience=${encodeURIComponent(audience)}`;
  const maxRetries = opts.maxRetries ?? 2;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const { res, body: answer } = await fetchJson(reqUrl, { headers: { Authorization: `Bearer ${bearer}` } });
    if (res.ok) {
      const body = answer;
      if (!body || typeof body.value !== "string" || !body.value) throw new PublishError("GitHub returned no OIDC token");
      return body.value;
    }
    const retryable = res.status === 429 || res.status >= 500;
    if (retryable && attempt < maxRetries) {
      const waitMs = parseRetryAfterMs(res.headers.get("retry-after")) ?? (attempt + 1) * 1e3;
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
async function submit(opts) {
  const directory = normalizeDirectoryUrl(opts.directory);
  let credential = opts.token || null;
  if (!credential) credential = await githubOidcToken(new URL(directory).origin);
  if (!credential) throw new PublishError("No credentials: set BULWARK_EXTENSIONS_TOKEN, or run in GitHub Actions with id-token: write and a trusted publisher set up.");
  const body = {};
  if (opts.slug) body.slug = opts.slug;
  if (opts.ref) body.ref = opts.ref;
  if (opts.subpath !== void 0 && opts.subpath !== "") body.subpath = opts.subpath;
  return call(`${directory}/api/v2/publish${opts.dryRun ? "/dry-run" : ""}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${credential}` },
    body: JSON.stringify(body)
  });
}
async function status(statusUrl, credential) {
  return call(statusUrl, { headers: { Authorization: `Bearer ${credential}` } });
}
function isTransientPollError(err) {
  return err instanceof PublishError && (err.status === void 0 || err.status === 429 || err.status >= 500);
}
async function waitFor(sub, credential, opts = {}) {
  const deadline = Date.now() + (opts.timeoutMs ?? 20 * 6e4);
  const maxErrors = opts.maxTransientErrors ?? 5;
  let current = sub;
  let delay = 3e3;
  let errors = 0;
  while (!SETTLED.has(current.status)) {
    if (Date.now() > deadline) throw new PublishError(`Still ${current.status} after waiting; follow it at ${current.url}`);
    await new Promise((r) => setTimeout(r, Math.min(delay, Math.max(0, deadline - Date.now()))));
    try {
      current = await status(current.statusUrl, credential);
      errors = 0;
      delay = Math.min(delay * 1.5, 3e4);
      opts.onUpdate?.(current);
    } catch (err) {
      if (!isTransientPollError(err) || ++errors > maxErrors || Date.now() >= deadline) throw err;
      delay = err.retryAfterMs !== void 0 ? Math.max(err.retryAfterMs, 1e3) : Math.min(delay * 1.5, 3e4);
    }
  }
  return current;
}
function describe(s) {
  const lines = [`${s.slug} ${s.version ?? ""}: ${s.status.replace(/_/g, " ")}${s.dryRun ? " (dry run)" : ""}`, `  ${s.url}`];
  if (s.source?.commit) lines.push(`  built from ${s.source.repo}@${s.source.commit.slice(0, 12)}${s.source.subpath ? ` (${s.source.subpath})` : ""}`);
  if (s.error) lines.push(...s.error.split("\n").map((l) => `  ! ${l}`));
  for (const e of s.checks?.webmail?.errors ?? []) lines.push(`  ! webmail would refuse it: ${e}`);
  for (const f of s.checks?.scan?.findings ?? []) lines.push(`  ${f.severity === "block" ? "!" : "-"} ${f.rule}: ${f.message}${f.file ? ` (${f.file}${f.line ? `:${f.line}` : ""})` : ""}`);
  return lines.join("\n");
}

// action/src/main.ts
function input(name) {
  return (process.env[`INPUT_${name.replace(/ /g, "_").toUpperCase()}`] ?? "").trim();
}
function boolInput(name, fallback) {
  const raw = input(name);
  if (!raw) return fallback;
  const lower = raw.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  throw new PublishError(`Invalid value for "${name}": expected "true" or "false", got "${raw}"`, void 0, "invalid_input");
}
function escapeCommand(value) {
  return value.replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}
function escapeTableCell(value) {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}
function codeFenceFor(text) {
  let max = 2;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > max) max = m[0].length;
  }
  return "`".repeat(max + 1);
}
function output(name, value) {
  if (process.env.GITHUB_OUTPUT) import_fs.default.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value.replace(/\r?\n/g, " ")}
`);
}
function summary(s) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  const rows = [
    `### ${s.dryRun ? "Dry run" : "Submission"} of ${s.slug ?? "extension"} ${s.version ?? ""}: ${s.status.replace(/_/g, " ")}`,
    "",
    `[Open on the directory](${s.url})`,
    ""
  ];
  if (s.status === "awaiting_review") rows.push("Built and checked. A reviewer approves it before it is published; you get an email with the result.", "");
  if (s.error) {
    const fence = codeFenceFor(s.error);
    rows.push(fence, s.error, fence, "");
  }
  const findings = s.checks?.scan?.findings ?? [];
  const compat = s.checks?.webmail;
  if (compat && !compat.ok) rows.push("**The webmail would refuse this bundle:**", ...compat.errors.map((e) => `- ${e}`), "");
  if (findings.length) {
    rows.push(
      "| | Rule | Where | Message |",
      "|---|---|---|---|",
      ...findings.map((f) => `| ${f.severity === "block" ? "\u274C" : "\u26A0\uFE0F"} | \`${escapeTableCell(f.rule)}\` | ${escapeTableCell(`${f.file ?? ""}${f.line ? `:${f.line}` : ""}`)} | ${escapeTableCell(f.message)} |`),
      ""
    );
  }
  import_fs.default.appendFileSync(process.env.GITHUB_STEP_SUMMARY, rows.join("\n") + "\n");
}
async function run() {
  const dryRun = boolInput("dry-run", false);
  const wait = boolInput("wait", true);
  const token = input("token") || null;
  const sub = await submit({
    directory: input("directory-url") || void 0,
    token,
    slug: input("slug") || void 0,
    ref: input("ref") || void 0,
    subpath: input("subpath"),
    dryRun
  });
  console.log(`Submitted ${sub.slug} ${sub.version ?? ""}: ${sub.url}`);
  output("submission-id", sub.id);
  output("submission-url", sub.url);
  let final = sub;
  if (wait) {
    final = await waitFor(sub, sub.pollToken ?? token ?? "", { onUpdate: (s) => console.log(`  ${s.status.replace(/_/g, " ")}`) });
  }
  output("status", final.status);
  console.log(describe(final));
  summary(final);
  if (FAILED.has(final.status)) {
    process.exitCode = 1;
    console.log(`::error title=Bulwark Extensions::${escapeCommand(`${final.slug ?? "extension"} ${final.version ?? ""} ${final.status.replace(/_/g, " ")}: ${(final.error ?? "see the job summary").split("\n")[0]}`)}`);
  }
}
run().catch((err) => {
  process.exitCode = 1;
  const message = err instanceof PublishError ? err.message : String(err);
  console.log(`::error title=Bulwark Extensions::${escapeCommand(message)}`);
});
