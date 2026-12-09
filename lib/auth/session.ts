// Browser sessions. One iron-session cookie holding the Bulwark account
// (Bulwark ID subject and name) and, when that account has GitHub linked,
// the author id and the session epoch. Every request loads the author row:
// a ban, a role change or a bumped epoch takes effect on the next request,
// not when the cookie expires. On bulwarkmail.org the session also ends
// when the shared bw_account hint is gone, that is after a sign-out on any
// Bulwark site (lib/auth/account-hint.ts).
import { getIronSession, type SessionOptions } from "iron-session";
import { cookies } from "next/headers";
import type { Role } from "@/lib/db/schema";
import { isBanned, isOrg, loadAuthor } from "./guard";
import { ownSecret } from "./secrets";
import { HINT_COOKIE, hintEnforced, initials } from "./account-hint";
import type { NoAuthorReason } from "./sign-in";

export const SESSION_COOKIE = "ext_author_session";

export interface SessionData {
  authorId?: string;
  epoch?: number;
  /** Bulwark ID subject of the signed-in account. */
  bwSub?: string;
  /** Its display name. */
  bwName?: string;
  /** Set when the account signed in without an author, and why. */
  noAuthor?: NoAuthorReason;
  [key: string]: unknown;
}

/**
 * The key that seals the session cookie: AUTHOR_SESSION_SECRET, checked on
 * every use (lib/auth/secrets.ts). Without a value that passes, no session is
 * opened or issued.
 */
export function sessionSecret(): string {
  return ownSecret("AUTHOR_SESSION_SECRET");
}

function options(): SessionOptions {
  return {
    password: sessionSecret(),
    cookieName: SESSION_COOKIE,
    ttl: 14 * 24 * 3600,
    cookieOptions: {
      secure: process.env.NODE_ENV === "production",
      httpOnly: true,
      sameSite: "lax" as const,
    },
  };
}

export async function getSession() {
  const store = await cookies();
  return getIronSession<SessionData>(store as never, options());
}

export class HttpError extends Error {
  constructor(readonly status: number, message: string, readonly code = "error") {
    super(message);
  }
}

const RANK: Record<Role, number> = { author: 0, reviewer: 1, admin: 2, super_admin: 3 };

export function hasRole(role: Role, needed: Role): boolean {
  return RANK[role] >= RANK[needed];
}

export type SessionUser = NonNullable<Awaited<ReturnType<typeof loadAuthor>>>;

/** Where sessions follow the hint: a session without the hint cookie beside it has ended. */
async function hintGone(): Promise<boolean> {
  if (!hintEnforced()) return false;
  return !(await cookies()).get(HINT_COOKIE)?.value;
}

/** The signed-in author, or null. Banned or outdated sessions, and organizations, count as signed out. */
export async function currentUser(): Promise<SessionUser | null> {
  const session = await getSession();
  if (!session.authorId || (await hintGone())) return null;
  const author = await loadAuthor(session.authorId);
  if (!author || isBanned(author) || isOrg(author) || (session.epoch ?? 0) !== author.sessionEpoch) return null;
  return author;
}

export interface Account {
  /** Bulwark ID subject; null for a session from before Bulwark accounts. */
  sub: string | null;
  name: string;
  initials: string;
  author: SessionUser | null;
  /** Why a signed-in Bulwark account has no author. */
  noAuthor: NoAuthorReason | null;
}

/**
 * Who is signed in: the Bulwark account, with its author when it has one.
 * Null when nobody is, and for a session whose author is banned or outdated.
 */
export async function currentAccount(): Promise<Account | null> {
  const session = await getSession();
  if (await hintGone()) return null;
  if (session.authorId) {
    const author = await currentUser();
    if (!author) return null;
    const name = session.bwName || author.displayName || author.githubLogin;
    return { sub: session.bwSub ?? null, name, initials: initials(name), author, noAuthor: null };
  }
  if (!session.bwSub) return null;
  const name = session.bwName || "Bulwark account";
  return { sub: session.bwSub, name, initials: initials(name), author: null, noAuthor: session.noAuthor ?? "no_github" };
}

export async function requireUser(): Promise<SessionUser> {
  const user = await currentUser();
  if (!user) throw new HttpError(401, "Sign in first", "unauthorized");
  return user;
}

export async function requireRole(role: Role): Promise<SessionUser> {
  const user = await requireUser();
  if (!hasRole(user.role, role)) throw new HttpError(403, "Not allowed", "forbidden");
  return user;
}

/** The origin of an http(s) URL, or null for anything else. */
function originOf(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * The origin the browser sent the request to. Behind nginx, request.url
 * carries the address Next listens on, so the host comes from the Host header
 * nginx passes on; the scheme is the one Next took from the connection or
 * X-Forwarded-Proto.
 */
function requestOrigin(request: Request): string | null {
  const url = new URL(request.url);
  return originOf(`${url.protocol}//${request.headers.get("host") ?? url.host}`);
}

/**
 * State-changing requests made with the cookie must come from our own pages.
 * SameSite=Lax already stops most cross-site posts; this closes the rest.
 * The Origin header has to be NEXT_PUBLIC_SITE_URL's origin, or the
 * request's own origin when that is unset. A write without an Origin, or a
 * site URL that is no URL, is refused.
 */
export function assertSameOrigin(request: Request): void {
  const site = process.env.NEXT_PUBLIC_SITE_URL;
  const expected = site ? originOf(site) : requestOrigin(request);
  const origin = originOf(request.headers.get("origin"));
  if (!expected || !origin || origin !== expected) throw new HttpError(403, "Cross-site request refused", "bad_origin");
}
