// Signing in with a Bulwark account: OpenID Connect against Bulwark ID
// (authentik at id.bulwarkmail.org), authorization code with PKCE, state and
// nonce. GitHub sign-in happens at Bulwark ID; the `github` scope adds the
// linked GitHub account's id and login to the ID token. This file runs the
// flow and checks what comes back. (lib/auth/oidc.ts is something else: it
// verifies the GitHub Actions tokens of trusted publishing.)
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createLocalJWKSet, errors as joseErrors, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";

export interface BulwarkIdConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  scopes: string;
}

export const SCOPES = "openid profile email github";
export const CALLBACK_PATH = "/api/v1/auth/callback";

/** Read from the environment on every use, so a changed .env applies after a restart without a rebuild. */
export function bulwarkIdConfig(): BulwarkIdConfig | null {
  const issuer = (process.env.BULWARK_ID_ISSUER ?? "").trim();
  const clientId = (process.env.BULWARK_ID_CLIENT_ID ?? "").trim();
  if (!issuer || !clientId) return null;
  return { issuer, clientId, clientSecret: process.env.BULWARK_ID_CLIENT_SECRET ?? "", scopes: SCOPES };
}

export function siteUrl(): string {
  return (process.env.NEXT_PUBLIC_SITE_URL || "http://localhost:3001").replace(/\/+$/, "");
}

export function redirectUri(): string {
  return `${siteUrl()}${CALLBACK_PATH}`;
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported: string[];
}

/** Kept in a short-lived sealed cookie between the redirect to Bulwark ID and the way back. */
export interface PendingLogin {
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
  /** A silent sign-in (prompt=none) started by proxy.ts. */
  silent: boolean;
}

export interface BulwarkIdentity {
  sub: string;
  name: string;
  /** Only an address Bulwark ID marks as verified. */
  email: string | null;
  githubId: number | null;
  githubLogin: string | null;
}

export type BulwarkIdFailure = "provider" | "state" | "code" | "discovery" | "token" | "id-token" | "issuer" | "audience" | "nonce";

export class BulwarkIdError extends Error {
  constructor(
    readonly reason: BulwarkIdFailure,
    detail?: string,
  ) {
    super(detail ? `${reason}: ${detail}` : reason);
    this.name = "BulwarkIdError";
  }
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

// Signature algorithms with a public key. "none" and the HMAC family are not
// taken: an HMAC "signature" could be made by anyone who knows the client secret.
const ALGORITHMS = ["RS256", "RS384", "RS512", "PS256", "PS384", "PS512", "ES256", "ES384", "ES512", "EdDSA"];
const DISCOVERY_TTL = 60 * 60_000;
const JWKS_TTL = 10 * 60_000;

const cache = globalThis as unknown as {
  __bwId?: { discovery: Map<string, { at: number; doc: Discovery }>; jwks: Map<string, { at: number; keys: JSONWebKeySet }> };
};
cache.__bwId ??= { discovery: new Map(), jwks: new Map() };

export function clearBulwarkIdCache(): void {
  cache.__bwId?.discovery.clear();
  cache.__bwId?.jwks.clear();
}

const trimSlash = (value: string) => value.replace(/\/+$/, "");

/** Provider endpoints must be https; plain http is taken for a provider on this machine only. */
function endpoint(value: unknown): string | null {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
    return url.protocol === "https:" || (url.protocol === "http:" && local) ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The discovery document. Its issuer has to be the configured one. */
export async function discover(config: BulwarkIdConfig, fetchImpl: FetchLike = fetch, now: number = Date.now()): Promise<Discovery> {
  const cached = cache.__bwId!.discovery.get(config.issuer);
  if (cached && now - cached.at < DISCOVERY_TTL) return cached.doc;
  if (!endpoint(config.issuer)) throw new BulwarkIdError("discovery", "BULWARK_ID_ISSUER is not an https address");
  let raw: Record<string, unknown>;
  try {
    const res = await fetchImpl(`${trimSlash(config.issuer)}/.well-known/openid-configuration`, { headers: { accept: "application/json" }, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    raw = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    throw new BulwarkIdError("discovery", err instanceof Error ? err.message : "request failed");
  }
  if (typeof raw.issuer !== "string" || trimSlash(raw.issuer) !== trimSlash(config.issuer)) {
    throw new BulwarkIdError("issuer", "the discovery document names another issuer");
  }
  const authorization = endpoint(raw.authorization_endpoint);
  const token = endpoint(raw.token_endpoint);
  const jwks = endpoint(raw.jwks_uri);
  if (!authorization || !token || !jwks) throw new BulwarkIdError("discovery", "an endpoint is missing or not https");
  const doc: Discovery = {
    issuer: raw.issuer,
    authorization_endpoint: authorization,
    token_endpoint: token,
    jwks_uri: jwks,
    token_endpoint_auth_methods_supported: Array.isArray(raw.token_endpoint_auth_methods_supported)
      ? raw.token_endpoint_auth_methods_supported.filter((m): m is string => typeof m === "string")
      : ["client_secret_basic"],
  };
  cache.__bwId!.discovery.set(config.issuer, { at: now, doc });
  return doc;
}

async function keySet(discovery: Discovery, fetchImpl: FetchLike, now: number, fresh = false): Promise<JSONWebKeySet> {
  const cached = cache.__bwId!.jwks.get(discovery.jwks_uri);
  if (!fresh && cached && now - cached.at < JWKS_TTL) return cached.keys;
  try {
    const res = await fetchImpl(discovery.jwks_uri, { headers: { accept: "application/json" }, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const keys = (await res.json()) as JSONWebKeySet;
    if (!keys || !Array.isArray(keys.keys)) throw new Error("not a key set");
    cache.__bwId!.jwks.set(discovery.jwks_uri, { at: now, keys });
    return keys;
  } catch (err) {
    throw new BulwarkIdError("discovery", `key set: ${err instanceof Error ? err.message : "request failed"}`);
  }
}

/** Fresh state, nonce and PKCE verifier for one sign-in. */
export function newPendingLogin(returnTo: string, silent: boolean): PendingLogin {
  const random = () => randomBytes(32).toString("base64url");
  return { state: random(), nonce: random(), verifier: random(), returnTo, silent };
}

export function authorizationUrl(discovery: Discovery, config: BulwarkIdConfig, pending: PendingLogin, redirect: string): string {
  const url = new URL(discovery.authorization_endpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", redirect);
  url.searchParams.set("scope", config.scopes);
  url.searchParams.set("state", pending.state);
  url.searchParams.set("nonce", pending.nonce);
  url.searchParams.set("code_challenge", createHash("sha256").update(pending.verifier, "ascii").digest("base64url"));
  url.searchParams.set("code_challenge_method", "S256");
  if (pending.silent) url.searchParams.set("prompt", "none");
  return url.toString();
}

function equal(a: string, b: string): boolean {
  const x = Buffer.from(a, "utf8");
  const y = Buffer.from(b, "utf8");
  return x.length === y.length && timingSafeEqual(x, y);
}

async function verifyIdToken(idToken: string, discovery: Discovery, config: BulwarkIdConfig, fetchImpl: FetchLike, now: number): Promise<JWTPayload> {
  const check = async (keys: JSONWebKeySet) =>
    (await jwtVerify(idToken, createLocalJWKSet(keys), { issuer: discovery.issuer, audience: config.clientId, algorithms: ALGORITHMS, clockTolerance: 60, currentDate: new Date(now) })).payload;
  try {
    try {
      return await check(await keySet(discovery, fetchImpl, now));
    } catch (err) {
      // Bulwark ID may have rotated its key since the set was cached.
      if (err instanceof joseErrors.JWKSNoMatchingKey) return await check(await keySet(discovery, fetchImpl, now, true));
      throw err;
    }
  } catch (err) {
    if (err instanceof BulwarkIdError) throw err;
    if (err instanceof joseErrors.JWTClaimValidationFailed) {
      if (err.claim === "iss") throw new BulwarkIdError("issuer", "the ID token names another issuer");
      if (err.claim === "aud") throw new BulwarkIdError("audience", "the ID token was issued for another client");
    }
    throw new BulwarkIdError("id-token", err instanceof Error ? err.name : "verification failed");
  }
}

const GITHUB_LOGIN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * What the directory takes from verified ID token claims. `github_id` is
 * GitHub's numeric user id as a string; both GitHub claims have to be there
 * and well-formed, or the account counts as having no GitHub linked.
 */
export function identityFromClaims(claims: JWTPayload): BulwarkIdentity {
  if (typeof claims.sub !== "string" || !claims.sub || claims.sub.length > 255) throw new BulwarkIdError("id-token", "no subject");
  const email = typeof claims.email === "string" && claims.email_verified === true ? claims.email.trim().toLowerCase().slice(0, 254) || null : null;
  const name = [claims.name, claims.preferred_username].find((v): v is string => typeof v === "string" && v.trim().length > 0)?.trim().slice(0, 200) ?? "";
  const rawId = typeof claims.github_id === "number" ? String(claims.github_id) : claims.github_id;
  const githubId = typeof rawId === "string" && /^[1-9][0-9]{0,15}$/.test(rawId) && Number.isSafeInteger(Number(rawId)) ? Number(rawId) : null;
  const githubLogin = typeof claims.github_login === "string" && GITHUB_LOGIN.test(claims.github_login) ? claims.github_login : null;
  const linked = githubId !== null && githubLogin !== null;
  return { sub: claims.sub, name, email, githubId: linked ? githubId : null, githubLogin: linked ? githubLogin : null };
}

export interface CallbackInput {
  config: BulwarkIdConfig;
  /** The query of the request Bulwark ID sent the browser back with. */
  params: URLSearchParams;
  /** From the sealed cookie set when the sign-in started. Null when there is none. */
  pending: PendingLogin | null;
  redirectUri: string;
  fetchImpl?: FetchLike;
  now?: number;
}

/**
 * The way back from Bulwark ID: check the state, swap the code for tokens
 * with the PKCE verifier, and verify the ID token (signature, issuer,
 * audience, expiry, nonce).
 */
export async function completeLogin(input: CallbackInput): Promise<BulwarkIdentity> {
  const { config, params, pending } = input;
  const fetchImpl = input.fetchImpl ?? fetch;
  const now = input.now ?? Date.now();

  if (params.get("error")) throw new BulwarkIdError("provider", (params.get("error") ?? "").slice(0, 80));
  const state = params.get("state");
  if (!pending || !state || !equal(state, pending.state)) throw new BulwarkIdError("state");
  const code = params.get("code");
  if (!code) throw new BulwarkIdError("code");

  const discovery = await discover(config, fetchImpl, now);
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: input.redirectUri, code_verifier: pending.verifier, client_id: config.clientId });
  const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (config.clientSecret) {
    if (discovery.token_endpoint_auth_methods_supported.includes("client_secret_post")) body.set("client_secret", config.clientSecret);
    else headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(config.clientId)}:${encodeURIComponent(config.clientSecret)}`).toString("base64")}`;
  }
  let tokens: Record<string, unknown>;
  try {
    const res = await fetchImpl(discovery.token_endpoint, { method: "POST", headers, body: body.toString(), redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    tokens = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    throw new BulwarkIdError("token", err instanceof Error ? err.message : "request failed");
  }
  const idToken = tokens.id_token;
  if (typeof idToken !== "string") throw new BulwarkIdError("token", "no ID token in the answer");

  const claims = await verifyIdToken(idToken, discovery, config, fetchImpl, now);
  // With several audiences the token must say it was issued to this client.
  if (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== config.clientId) throw new BulwarkIdError("audience", "azp is another client");
  if (typeof claims.nonce !== "string" || !equal(claims.nonce, pending.nonce)) throw new BulwarkIdError("nonce");
  return identityFromClaims(claims);
}
