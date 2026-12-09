import { cookies } from "next/headers";
import { HINT_COOKIE, clearHintCookieOptions } from "@/lib/auth/account-hint";
import { siteUrl } from "@/lib/auth/bulwark-id";
import { safeReturnTo } from "@/lib/auth/return-to";
import { assertSameOrigin, getSession, HttpError } from "@/lib/auth/session";
import { signOutRedirect } from "@/lib/auth/sign-out";
import { errorResponse } from "@/lib/utils";

// Sign-out, posted by the account menu's form. Ends the directory session,
// clears the bw_account hint, then sends the browser on to the licence
// portal's sign-out, which ends the Bulwark ID session as well.
export async function POST(request: Request) {
  try {
    assertSameOrigin(request);
  } catch (err) {
    if (err instanceof HttpError) return errorResponse(err.message, err.status);
    throw err;
  }
  let returnTo = "/";
  try {
    const form = await request.formData();
    const value = form.get("returnTo");
    returnTo = safeReturnTo(typeof value === "string" ? value : null, "/");
  } catch {
    // No form body: back to the start page.
  }
  // Staff pages answer "not found" once signed out.
  if (returnTo === "/admin" || returnTo.startsWith("/admin/") || returnTo.startsWith("/admin?")) returnTo = "/";
  const session = await getSession();
  session.destroy();
  (await cookies()).set(HINT_COOKIE, "", clearHintCookieOptions());
  return new Response(null, { status: 303, headers: { Location: signOutRedirect(siteUrl(), returnTo) } });
}
