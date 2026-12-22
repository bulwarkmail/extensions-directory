// Run: npx vitest run tests/bulwark-sign-in.test.ts
//
// Sign-in with a Bulwark account through the real routes against a fake
// Bulwark ID (discovery, key set and token endpoint served from a stubbed
// fetch, ID tokens signed with a key made for the test). Covers the mapping
// to authors (GitHub claims present or absent), the bw_account hint, silent
// sign-in errors, sessions following the hint, and sign-out.
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeHint } from "@/lib/auth/account-hint";
import { clearBulwarkIdCache, identityFromClaims } from "@/lib/auth/bulwark-id";
import { freshSecret } from "./helpers/secrets";

const ISSUER = "https://id.example.test/application/o/bulwark-extensions/";
const CLIENT = "bulwark-extensions";
const jar = () => (globalThis as { __cookieJar?: Map<string, string> }).__cookieJar!;

const { db } = await import("@/lib/db/client");
const { authors } = await import("@/lib/db/schema");

let privateKey: CryptoKey;
let claims: Record<string, unknown>;
let lastAuthorize: URL;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256");
  privateKey = pair.privateKey as CryptoKey;
  const jwk = { ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === `${ISSUER}.well-known/openid-configuration`) {
      return Response.json({
        issuer: ISSUER,
        authorization_endpoint: "https://id.example.test/application/o/authorize/",
        token_endpoint: "https://id.example.test/application/o/token/",
        jwks_uri: "https://id.example.test/application/o/bulwark-extensions/jwks/",
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    }
    if (url === "https://id.example.test/application/o/bulwark-extensions/jwks/") return Response.json({ keys: [jwk] });
    if (url === "https://id.example.test/application/o/token/") {
      const body = new URLSearchParams(String(init?.body));
      if (body.get("code") !== "good-code" || !body.get("code_verifier")) return new Response("bad", { status: 400 });
      const idToken = await new SignJWT({ ...claims, nonce: lastAuthorize.searchParams.get("nonce") })
        .setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(ISSUER).setAudience(CLIENT).setIssuedAt().setExpirationTime("5m")
        .sign(privateKey);
      return Response.json({ access_token: "x", token_type: "Bearer", id_token: idToken });
    }
    return new Response("not found", { status: 404 });
  });
  db.insert(authors).values([
    { id: "author-ada", githubId: 1001, githubLogin: "ada-old", displayName: "Ada", email: "old@example.com", role: "reviewer" },
    { id: "author-banned", githubId: 1002, githubLogin: "bad", displayName: "Bad", banned: true, bannedAt: new Date() },
  ]).run();
});

beforeEach(() => {
  vi.stubEnv("AUTHOR_SESSION_SECRET", freshSecret());
  vi.stubEnv("BULWARK_ID_ISSUER", ISSUER);
  vi.stubEnv("BULWARK_ID_CLIENT_ID", CLIENT);
  vi.stubEnv("BULWARK_ID_CLIENT_SECRET", "test-client-secret");
  vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://extensions.test");
  clearBulwarkIdCache();
  jar().clear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

/** GET /api/v1/auth/login, then the callback with the code; returns the callback's redirect target. */
async function signInWith(c: Record<string, unknown>, opts: { returnTo?: string; prompt?: string } = {}): Promise<string> {
  claims = c;
  const { GET: login } = await import("@/app/api/v1/auth/login/route");
  const q = new URLSearchParams({ returnTo: opts.returnTo ?? "/dashboard", ...(opts.prompt ? { prompt: opts.prompt } : {}) });
  const start = await login(new NextRequest(`https://extensions.test/api/v1/auth/login?${q}`));
  lastAuthorize = new URL(start.headers.get("location")!);
  return callback(new URLSearchParams({ code: "good-code", state: lastAuthorize.searchParams.get("state")! }));
}

async function callback(params: URLSearchParams): Promise<string> {
  const { GET } = await import("@/app/api/v1/auth/callback/route");
  const res = await GET(new NextRequest(`https://extensions.test/api/v1/auth/callback?${params}`));
  return res.headers.get("location") ?? `status ${res.status}`;
}

const session = async () => {
  const { currentAccount, currentUser } = await import("@/lib/auth/session");
  return { account: await currentAccount(), user: await currentUser() };
};

describe("the authorize request", () => {
  it("uses PKCE, state, nonce and the github scope", async () => {
    await signInWith({ sub: "bw-1", name: "Ada" });
    expect(lastAuthorize.origin + lastAuthorize.pathname).toBe("https://id.example.test/application/o/authorize/");
    expect(Object.fromEntries(lastAuthorize.searchParams)).toMatchObject({
      response_type: "code", client_id: CLIENT, redirect_uri: "https://extensions.test/api/v1/auth/callback",
      scope: "openid profile email github", code_challenge_method: "S256",
    });
    expect(lastAuthorize.searchParams.get("state")).toBeTruthy();
    expect(lastAuthorize.searchParams.get("nonce")).toBeTruthy();
    expect(lastAuthorize.searchParams.get("prompt")).toBeNull();
  });
});

describe("an account with GitHub linked", () => {
  it("signs in as the existing author with that GitHub id and links the Bulwark account to it", async () => {
    const count = db.select().from(authors).all().length;
    const to = await signInWith({ sub: "bw-ada", name: "Ada Lovelace", email: "ada@example.com", email_verified: true, github_id: "1001", github_login: "ada" });
    expect(to).toBe("https://extensions.test/dashboard");
    const { account, user } = await session();
    expect(user?.id).toBe("author-ada");
    expect(account).toMatchObject({ sub: "bw-ada", name: "Ada Lovelace", initials: "AL", noAuthor: null });
    expect(db.select().from(authors).all()).toHaveLength(count);
    expect(db.select().from(authors).where(eq(authors.id, "author-ada")).get()).toMatchObject({
      bulwarkSub: "bw-ada", githubLogin: "ada", displayName: "Ada Lovelace", email: "ada@example.com", avatarUrl: "https://avatars.githubusercontent.com/u/1001", role: "reviewer",
    });
    expect(decodeHint(jar().get("bw_account"))).toEqual({ v: 1, n: "Ada Lovelace", g: "ada" });
  });

  it("creates the author on a first sign-in", async () => {
    await signInWith({ sub: "bw-new", preferred_username: "newbie", github_id: 3003, github_login: "newbie" });
    const row = db.select().from(authors).where(eq(authors.githubId, 3003)).get();
    expect(row).toMatchObject({ githubLogin: "newbie", displayName: "newbie", bulwarkSub: "bw-new", kind: "user", email: null });
    expect((await session()).user?.id).toBe(row!.id);
  });

  it("moves the Bulwark account when it now links another GitHub account", async () => {
    await signInWith({ sub: "bw-mover", name: "M", github_id: 4004, github_login: "first" });
    await signInWith({ sub: "bw-mover", name: "M", github_id: 4005, github_login: "second" });
    expect(db.select().from(authors).where(eq(authors.githubId, 4004)).get()?.bulwarkSub).toBeNull();
    expect(db.select().from(authors).where(eq(authors.githubId, 4005)).get()?.bulwarkSub).toBe("bw-mover");
  });

  it("gets no author when that author is banned", async () => {
    const to = await signInWith({ sub: "bw-bad", name: "Bad", github_id: "1002", github_login: "bad" });
    expect(to).toBe("https://extensions.test/banned");
    const { account, user } = await session();
    expect(user).toBeNull();
    expect(account).toMatchObject({ author: null, noAuthor: "banned" });
  });
});

describe("an account without GitHub linked", () => {
  it("gets a session that knows the account but no author, and no author row", async () => {
    const count = db.select().from(authors).all().length;
    const to = await signInWith({ sub: "bw-plain", name: "Grace Hopper", email: "grace@example.com", email_verified: true });
    expect(to).toBe("https://extensions.test/dashboard");
    expect(db.select().from(authors).all()).toHaveLength(count);
    const { account, user } = await session();
    expect(user).toBeNull();
    expect(account).toMatchObject({ sub: "bw-plain", name: "Grace Hopper", author: null, noAuthor: "no_github" });
    expect(decodeHint(jar().get("bw_account"))).toEqual({ v: 1, n: "Grace Hopper" });
    expect(jar().get("bw_account")).not.toContain(Buffer.from("grace@").toString("base64url").slice(0, 6));
  });

  it("is told to link GitHub on pages that need an author", async () => {
    await signInWith({ sub: "bw-plain", name: "Grace Hopper" });
    const { SignInPrompt } = await import("@/components/sign-in-prompt");
    const html = JSON.stringify(await SignInPrompt({ title: "Sign in to see your extensions.", text: "x", returnTo: "/dashboard" }));
    expect(html).toContain("Publishing needs GitHub linked to your Bulwark account.");
    expect(html).toContain("https://id.bulwarkmail.org/if/user/#/settings");
    expect(html).toContain("Sign in again");
    expect(html).toContain("/api/v1/auth/login?returnTo=%2Fdashboard");
  });

  it("is shown in the header", async () => {
    await signInWith({ sub: "bw-plain", name: "Grace Hopper" });
    const { GET } = await import("@/app/api/v1/auth/me/route");
    const body = await (await GET()).json();
    expect(body).toEqual({ account: { name: "Grace Hopper", initials: "GH", noAuthor: "no_github" } });
  });
});

describe("GitHub claims", () => {
  it.each([
    ["both, id as string", { github_id: "42", github_login: "octo" }, { githubId: 42, githubLogin: "octo" }],
    ["both, id as number", { github_id: 42, github_login: "octo" }, { githubId: 42, githubLogin: "octo" }],
    ["none", {}, { githubId: null, githubLogin: null }],
    ["an id without login", { github_id: "42" }, { githubId: null, githubLogin: null }],
    ["a login without id", { github_login: "octo" }, { githubId: null, githubLogin: null }],
    ["an id that is no number", { github_id: "42abc", github_login: "octo" }, { githubId: null, githubLogin: null }],
    ["a login that is no GitHub login", { github_id: "42", github_login: "../x" }, { githubId: null, githubLogin: null }],
  ])("%s", (_name, extra, expected) => {
    expect(identityFromClaims({ sub: "s", ...extra })).toMatchObject(expected);
  });

  it("takes an email only when it is verified", () => {
    expect(identityFromClaims({ sub: "s", email: "A@Example.com", email_verified: true }).email).toBe("a@example.com");
    expect(identityFromClaims({ sub: "s", email: "a@example.com", email_verified: false }).email).toBeNull();
  });
});

describe("failures", () => {
  it("a silent sign-in that Bulwark ID answers with login_required clears the hint and goes back signed out", async () => {
    jar().set("bw_account", "x");
    claims = {};
    const { GET: login } = await import("@/app/api/v1/auth/login/route");
    const start = await login(new NextRequest("https://extensions.test/api/v1/auth/login?prompt=none&returnTo=%2Fplugins%3Fq%3Da"));
    lastAuthorize = new URL(start.headers.get("location")!);
    expect(lastAuthorize.searchParams.get("prompt")).toBe("none");
    const to = await callback(new URLSearchParams({ error: "login_required", state: lastAuthorize.searchParams.get("state")! }));
    expect(to).toBe("https://extensions.test/plugins?q=a");
    expect(jar().get("bw_account")).toBe("");
    expect((await session()).account).toBeNull();
  });

  it("a callback nobody started signs nobody out", async () => {
    await signInWith({ sub: "bw-ada", name: "Ada", github_id: "1001", github_login: "ada" });
    const to = await callback(new URLSearchParams({ error: "login_required" }));
    expect(to).toBe("status 400");
    expect((await session()).user?.id).toBe("author-ada");
  });

  it("a sign-in finished in another browser starts over, once", async () => {
    // The emailed link was opened on a phone: a code, but no pending login here.
    const link = new URLSearchParams({ code: "good-code", state: "from-the-other-browser" });
    expect(await callback(link)).toBe("https://extensions.test/api/v1/auth/login");
    expect((await session()).account).toBeNull();
    // A browser that keeps losing the pending login gets the message, not a loop.
    expect(await callback(link)).toBe("status 400");
    // The new attempt goes through and ends signed in.
    expect(await signInWith({ sub: "bw-ada", name: "Ada", github_id: "1001", github_login: "ada" })).toBe("https://extensions.test/dashboard");
    expect((await session()).user?.id).toBe("author-ada");
  });

  it("a state that doesn't match is refused", async () => {
    claims = { sub: "bw-ada", github_id: "1001", github_login: "ada" };
    const { GET: login } = await import("@/app/api/v1/auth/login/route");
    await login(new NextRequest("https://extensions.test/api/v1/auth/login"));
    expect(await callback(new URLSearchParams({ code: "good-code", state: "forged" }))).toBe("status 400");
    expect((await session()).account).toBeNull();
  });
});

describe("on bulwarkmail.org the session follows the hint", () => {
  it("ends when bw_account is gone, and holds while it is there", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://extensions.bulwarkmail.org");
    await signInWith({ sub: "bw-ada", name: "Ada", github_id: "1001", github_login: "ada" });
    expect((await session()).user?.id).toBe("author-ada");
    jar().delete("bw_account");
    expect(await session()).toEqual({ account: null, user: null });
  });

  it("not in development", async () => {
    await signInWith({ sub: "bw-ada", name: "Ada", github_id: "1001", github_login: "ada" });
    jar().delete("bw_account");
    expect((await session()).user?.id).toBe("author-ada");
  });
});

describe("sign-out", () => {
  const post = async (origin: string | null, returnTo = "/extension/x") => {
    const { POST } = await import("@/app/api/v1/auth/logout/route");
    const form = new FormData();
    form.set("returnTo", returnTo);
    return POST(new Request("https://extensions.test/api/v1/auth/logout", { method: "POST", body: form, headers: origin ? { origin } : {} }));
  };

  it("ends the session, clears the hint and goes on to the portal's sign-out on bulwarkmail.org", async () => {
    vi.stubEnv("NEXT_PUBLIC_SITE_URL", "https://extensions.bulwarkmail.org");
    await signInWith({ sub: "bw-ada", name: "Ada", github_id: "1001", github_login: "ada" });
    const res = await post("https://extensions.bulwarkmail.org");
    expect(res.status).toBe(303);
    const to = new URL(res.headers.get("location")!);
    expect(to.origin + to.pathname).toBe("https://license.bulwarkmail.org/api/auth/signout");
    expect(to.searchParams.get("next")).toBe("https://extensions.bulwarkmail.org/extension/x");
    expect(jar().get("bw_account")).toBe("");
    expect(jar().get("ext_author_session") ?? "").toBe("");
  });

  it("in development goes straight back to the page", async () => {
    await signInWith({ sub: "bw-ada", name: "Ada", github_id: "1001", github_login: "ada" });
    const res = await post("https://extensions.test", "/admin/reviews");
    expect(res.headers.get("location")).toBe("https://extensions.test/");
  });

  it("refuses a post from another site", async () => {
    await signInWith({ sub: "bw-ada", name: "Ada", github_id: "1001", github_login: "ada" });
    expect((await post("https://evil.test")).status).toBe(403);
    expect((await session()).user?.id).toBe("author-ada");
  });
});

describe("old links", () => {
  it("/api/v1/auth/github goes to the new sign-in with the same returnTo", async () => {
    const { GET } = await import("@/app/api/v1/auth/github/route");
    const res = await GET(new NextRequest("https://extensions.test/api/v1/auth/github?returnTo=%2Fdashboard%2Fnew"));
    expect(res.headers.get("location")).toBe("https://extensions.test/api/v1/auth/login?returnTo=%2Fdashboard%2Fnew");
  });
});
