// Silent sign-in: a page request that carries the bw_account hint (someone is
// signed in to Bulwark ID) but no directory session is sent once to Bulwark
// ID with prompt=none and comes back to the same page, signed in. The
// bw_sso_try cookie, set before the redirect, keeps a failed attempt from
// looping. Only real page navigations: no API routes, no Next internals, no
// files, no prefetches or client-side fetches.
import { decodeHint } from "./account-hint";

export interface SilentSignInInput {
  method: string;
  pathname: string;
  headers: Headers;
  /** Value of the bw_account cookie. */
  hint: string | null | undefined;
  /** bw_sso_try is set: a silent sign-in was tried in the last ten minutes. */
  tried: boolean;
  /** The directory already has a session for a Bulwark account. */
  hasSession: boolean;
}

export function isPageNavigation(method: string, pathname: string, headers: Headers): boolean {
  if (method !== "GET") return false;
  if (pathname === "/api" || pathname.startsWith("/api/") || pathname.startsWith("/_next/") || pathname.startsWith("/.well-known/")) return false;
  // A file (icon.svg, robots.txt, sitemap.xml, ...), not a page.
  const last = pathname.slice(pathname.lastIndexOf("/") + 1);
  if (last.includes(".")) return false;
  if (headers.has("next-router-prefetch") || headers.get("purpose") === "prefetch" || headers.get("sec-purpose")?.includes("prefetch")) return false;
  // Client-side navigations fetch the page's data, not the document.
  if (headers.has("rsc") || headers.has("next-router-state-tree")) return false;
  const dest = headers.get("sec-fetch-dest");
  if (dest !== null && dest !== "document") return false;
  return true;
}

export function wantsSilentSignIn(input: SilentSignInInput): boolean {
  if (input.hasSession || input.tried) return false;
  if (!decodeHint(input.hint)) return false;
  return isPageNavigation(input.method, input.pathname, input.headers);
}

/** Where to send the browser: the directory's own sign-in, silent, back to this page. */
export function silentSignInPath(pathname: string, search: string): string {
  return `/api/v1/auth/login?prompt=none&returnTo=${encodeURIComponent(`${pathname}${search}`)}`;
}

/** Set when the callback starts a lost sign-in over; while it is there no second restart is made. Host-only. */
export const SIGNIN_RESTART_COOKIE = "ext_signin_restart";
export const SIGNIN_RESTART_MAX_AGE = 60;

/**
 * Whether to start a sign-in over that Bulwark ID finished but this browser
 * has no pending login for: the emailed sign-in link was opened in another
 * browser or on a phone, or after the pending cookie's ten minutes. The person
 * is signed in at Bulwark ID by then, so the new attempt passes straight
 * through. Only once a minute, so a browser that drops cookies can't loop.
 */
export function restartLostSignIn(input: { params: URLSearchParams; pending: unknown; restarted: boolean }): boolean {
  return input.pending === null && !input.params.has("error") && Boolean(input.params.get("code")) && !input.restarted;
}
