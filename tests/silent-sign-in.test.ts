// Run: npx vitest run tests/silent-sign-in.test.ts
//
// The silent sign-in decision in proxy.ts: only a GET page navigation that
// carries the bw_account hint, with no session and no recent attempt, goes to
// Bulwark ID with prompt=none, and it sets bw_sso_try before it does.
import { sealData } from "iron-session";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeHint } from "@/lib/auth/account-hint";
import { wantsSilentSignIn } from "@/lib/auth/silent-sign-in";
import { freshSecret } from "./helpers/secrets";

const HINT = encodeHint("Ada Lovelace", "ada");
const page = (headers: Record<string, string> = {}) => new Headers({ "sec-fetch-dest": "document", ...headers });
const base = { method: "GET", pathname: "/plugins", headers: page(), hint: HINT, tried: false, hasSession: false };

describe("decision", () => {
  it("signs in silently on a page navigation with the hint and no session", () => {
    expect(wantsSilentSignIn(base)).toBe(true);
  });

  it("does so without fetch metadata headers too (older browsers)", () => {
    expect(wantsSilentSignIn({ ...base, headers: new Headers() })).toBe(true);
  });

  it.each([
    ["no hint", { hint: undefined }],
    ["a hint that isn't one", { hint: "garbage" }],
    ["a session already", { hasSession: true }],
    ["an attempt in the last ten minutes", { tried: true }],
    ["a POST", { method: "POST" }],
    ["an API route", { pathname: "/api/v2/me" }],
    ["the sign-in route", { pathname: "/api/v1/auth/callback" }],
    ["Next's files", { pathname: "/_next/static/chunks/main.js" }],
    ["a file", { pathname: "/icon.svg" }],
    ["robots.txt", { pathname: "/robots.txt" }],
    ["the key file", { pathname: "/.well-known/bulwark-extension-keys.json" }],
    ["a router prefetch", { headers: page({ "next-router-prefetch": "1" }) }],
    ["a purpose: prefetch request", { headers: page({ purpose: "prefetch" }) }],
    ["a speculative prefetch", { headers: page({ "sec-purpose": "prefetch;prerender" }) }],
    ["a client-side navigation", { headers: new Headers({ rsc: "1", "sec-fetch-dest": "empty" }) }],
    ["an image request", { headers: new Headers({ "sec-fetch-dest": "image" }) }],
    ["a frame", { headers: new Headers({ "sec-fetch-dest": "iframe" }) }],
  ])("not with %s", (_name, change) => {
    expect(wantsSilentSignIn({ ...base, ...change })).toBe(false);
  });
});

describe("proxy", () => {
  const secret = freshSecret();
  beforeEach(() => {
    vi.stubEnv("AUTHOR_SESSION_SECRET", secret);
    vi.stubEnv("BULWARK_ID_ISSUER", "https://id.example.test/application/o/bulwark-extensions/");
    vi.stubEnv("BULWARK_ID_CLIENT_ID", "bulwark-extensions");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const request = (cookies: Record<string, string>, path = "/extension/jitsi-meet?tab=versions") =>
    new NextRequest(`https://extensions.test${path}`, {
      headers: { "sec-fetch-dest": "document", cookie: Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join("; ") },
    });

  it("redirects to the silent sign-in, back to the same page, and marks the attempt", async () => {
    const { proxy } = await import("@/proxy");
    const res = await proxy(request({ bw_account: HINT }));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get("location")!);
    expect(location.origin).toBe("https://extensions.test");
    expect(location.pathname).toBe("/api/v1/auth/login");
    expect(location.searchParams.get("prompt")).toBe("none");
    expect(location.searchParams.get("returnTo")).toBe("/extension/jitsi-meet?tab=versions");
    expect(res.cookies.get("bw_sso_try")).toMatchObject({ value: "1", maxAge: 600, path: "/" });
    expect(res.cookies.get("bw_sso_try")?.domain).toBeUndefined();
  });

  it("lets the page through with a session for a Bulwark account", async () => {
    const { proxy } = await import("@/proxy");
    const session = await sealData({ bwSub: "abc", bwName: "Ada" }, { password: secret, ttl: 14 * 24 * 3600 });
    const res = await proxy(request({ bw_account: HINT, ext_author_session: session }));
    expect(res.headers.get("location")).toBeNull();
  });

  it("still signs in silently over a session from before Bulwark accounts", async () => {
    const { proxy } = await import("@/proxy");
    const session = await sealData({ authorId: "old", epoch: 0 }, { password: secret, ttl: 14 * 24 * 3600 });
    const res = await proxy(request({ bw_account: HINT, ext_author_session: session }));
    expect(res.headers.get("location")).toContain("/api/v1/auth/login?prompt=none");
  });

  it("lets the page through after an attempt and without the hint", async () => {
    const { proxy } = await import("@/proxy");
    expect((await proxy(request({ bw_account: HINT, bw_sso_try: "1" }))).headers.get("location")).toBeNull();
    expect((await proxy(request({}))).headers.get("location")).toBeNull();
  });
});
