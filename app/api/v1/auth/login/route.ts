import { NextRequest } from "next/server";
import { authorizationUrl, bulwarkIdConfig, discover, newPendingLogin, redirectUri, siteUrl } from "@/lib/auth/bulwark-id";
import { savePendingLogin } from "@/lib/auth/pending-login";
import { safeReturnTo } from "@/lib/auth/return-to";
import { errorResponse } from "@/lib/utils";

// Starts a sign-in with the Bulwark account. `prompt=none` is the silent
// sign-in proxy.ts starts when the bw_account hint says someone is signed in
// to Bulwark ID but this site has no session yet.
export async function GET(request: NextRequest) {
  const params = request.nextUrl.searchParams;
  const returnTo = safeReturnTo(params.get("returnTo"));
  const silent = params.get("prompt") === "none";
  const config = bulwarkIdConfig();
  try {
    if (!config) throw new Error("BULWARK_ID_ISSUER or BULWARK_ID_CLIENT_ID is not set");
    const pending = newPendingLogin(returnTo, silent);
    const url = authorizationUrl(await discover(config), config, pending, redirectUri());
    await savePendingLogin(pending);
    return Response.redirect(url);
  } catch (error) {
    console.error("Sign-in start failed:", error instanceof Error ? error.message : error);
    // A silent sign-in that can't start leaves the visitor where they were, signed out.
    if (silent) return Response.redirect(`${siteUrl()}${returnTo}`);
    return errorResponse("Sign-in is not available right now. Try again later.", 503);
  }
}
