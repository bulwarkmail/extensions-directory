// Where the directory's sign-out sends the browser after ending its own
// session: the licence portal's sign-out, which ends the portal session and
// the Bulwark ID session too, then comes back to the directory.
import { hintEnforced } from "./account-hint";

export const PORTAL_SIGNOUT_URL = "https://license.bulwarkmail.org/api/auth/signout";

/**
 * On bulwarkmail.org: the portal's sign-out (BULWARK_SIGNOUT_URL overrides
 * it) with `next` = the directory page. Elsewhere (development) only when
 * BULWARK_SIGNOUT_URL is set, otherwise straight back to the page.
 */
export function signOutRedirect(site: string, returnTo: string): string {
  const back = `${site}${returnTo}`;
  const configured = (process.env.BULWARK_SIGNOUT_URL ?? "").trim();
  const target = configured || (hintEnforced(site) ? PORTAL_SIGNOUT_URL : "");
  if (!target) return back;
  const url = new URL(target);
  url.searchParams.set("next", back);
  return url.toString();
}
