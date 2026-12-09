// The account URLs every Bulwark site's header uses (same entries, words and
// order on every site). The licence portal is the account hub; Bulwark ID
// holds the sign-in settings, GitHub linking included.

export const ACCOUNT_URL = "https://license.bulwarkmail.org/account";
export const EXTENSIONS_URL = "https://extensions.bulwarkmail.org/dashboard";
export const SECURITY_URL = "https://id.bulwarkmail.org/if/user/#/settings";

/** The directory's own sign-in, coming back to `returnTo`. */
export function signInHref(returnTo: string): string {
  return `/api/v1/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
}
