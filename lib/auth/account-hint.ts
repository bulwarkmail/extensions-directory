// The hint cookie every Bulwark site shares: bw_account says who is signed in
// to Bulwark ID, for display only. The directory writes it after a sign-in
// and clears it on sign-out. On bulwarkmail.org it is set for the whole
// domain and the directory's own session ends as soon as it is gone, so a
// sign-out on any Bulwark site signs out here too. It is never used to
// decide what someone may do: the website and the status page read it in
// the browser, so it holds no email address and nothing secret.

export const HINT_COOKIE = "bw_account";
/** Host-only marker that a silent sign-in was just tried, so a failed one doesn't loop. */
export const SSO_TRY_COOKIE = "bw_sso_try";
export const THEME_COOKIE = "bw_theme";

export const HINT_MAX_AGE = 14 * 24 * 3600;
export const SSO_TRY_MAX_AGE = 600;

export interface AccountHint {
  v: 1;
  /** Display name. */
  n: string;
  /** GitHub login, when the account has GitHub linked. */
  g?: string;
}

/** The `name` claim, else the part of the email before "@", cut to 60 characters. */
export function hintName(name: string | null | undefined, email: string | null | undefined): string {
  const fromName = (name ?? "").trim();
  const value = fromName || (email ?? "").split("@")[0].trim();
  return Array.from(value).slice(0, 60).join("");
}

export function encodeHint(name: string, githubLogin?: string | null): string {
  const hint: AccountHint = { v: 1, n: name };
  if (githubLogin) hint.g = githubLogin;
  return Buffer.from(JSON.stringify(hint), "utf8").toString("base64url");
}

/** The hint, or null for anything that isn't one. The value comes from the browser: treat it as text only. */
export function decodeHint(value: string | null | undefined): AccountHint | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<AccountHint> | null;
    if (!parsed || parsed.v !== 1 || typeof parsed.n !== "string") return null;
    return { v: 1, n: parsed.n, ...(typeof parsed.g === "string" ? { g: parsed.g } : {}) };
  } catch {
    return null;
  }
}

/** First letter of the first and the last word, upper-cased: one or two characters. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return "";
  const first = Array.from(words[0])[0] ?? "";
  const last = words.length > 1 ? (Array.from(words[words.length - 1])[0] ?? "") : "";
  return (first + last).toUpperCase();
}

/**
 * "bulwarkmail.org" when the site runs on that domain (production), so the
 * cookie reaches every Bulwark site; undefined elsewhere (a host-only cookie
 * in development).
 */
export function hintDomain(siteUrl: string | null | undefined = process.env.NEXT_PUBLIC_SITE_URL): string | undefined {
  if (!siteUrl) return undefined;
  try {
    const host = new URL(siteUrl).hostname.toLowerCase();
    return host === "bulwarkmail.org" || host.endsWith(".bulwarkmail.org") ? "bulwarkmail.org" : undefined;
  } catch {
    return undefined;
  }
}

/** Sessions follow the hint only where the hint is shared, that is on bulwarkmail.org. */
export function hintEnforced(siteUrl?: string | null): boolean {
  return hintDomain(siteUrl) !== undefined;
}

export interface CookieOptions {
  domain?: string;
  path: string;
  maxAge: number;
  sameSite: "lax";
  secure: boolean;
  httpOnly: boolean;
}

/** Attributes for bw_account: shared on bulwarkmail.org and readable by scripts there. */
export function hintCookieOptions(maxAge = HINT_MAX_AGE, siteUrl?: string | null): CookieOptions {
  const domain = hintDomain(siteUrl);
  return { ...(domain ? { domain } : {}), path: "/", maxAge, sameSite: "lax", secure: domain !== undefined, httpOnly: false };
}

/** Same name, Domain and Path with Max-Age=0. */
export function clearHintCookieOptions(siteUrl?: string | null): CookieOptions {
  return hintCookieOptions(0, siteUrl);
}

export function ssoTryCookieOptions(): CookieOptions {
  return { path: "/", maxAge: SSO_TRY_MAX_AGE, sameSite: "lax", secure: process.env.NODE_ENV === "production", httpOnly: true };
}
