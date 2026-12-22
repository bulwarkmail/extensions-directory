import { NextRequest } from "next/server";
import { cookies } from "next/headers";
import { BulwarkIdError, bulwarkIdConfig, completeLogin, redirectUri, siteUrl } from "@/lib/auth/bulwark-id";
import { HINT_COOKIE, SSO_TRY_COOKIE, clearHintCookieOptions, encodeHint, hintCookieOptions, hintName } from "@/lib/auth/account-hint";
import { takePendingLogin } from "@/lib/auth/pending-login";
import { safeReturnTo } from "@/lib/auth/return-to";
import { getSession } from "@/lib/auth/session";
import { authorForSignIn } from "@/lib/auth/sign-in";
import { SIGNIN_RESTART_COOKIE, SIGNIN_RESTART_MAX_AGE, restartLostSignIn } from "@/lib/auth/silent-sign-in";
import { errorResponse } from "@/lib/utils";

// The way back from Bulwark ID. Starts a session for the Bulwark account,
// with the author keyed by the linked GitHub account when there is one, and
// writes the bw_account hint the other Bulwark sites read.
export async function GET(request: NextRequest) {
  const site = siteUrl();
  const pending = await takePendingLogin();
  const returnTo = safeReturnTo(pending?.returnTo, "/");
  const session = await getSession();
  const store = await cookies();
  const config = bulwarkIdConfig();

  if (restartLostSignIn({ params: request.nextUrl.searchParams, pending, restarted: store.has(SIGNIN_RESTART_COOKIE) })) {
    store.set(SIGNIN_RESTART_COOKIE, "1", { path: "/api/v1/auth", maxAge: SIGNIN_RESTART_MAX_AGE, httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
    return Response.redirect(`${site}/api/v1/auth/login`);
  }

  let identity;
  try {
    if (!config) throw new BulwarkIdError("discovery", "BULWARK_ID_ISSUER or BULWARK_ID_CLIENT_ID is not set");
    identity = await completeLogin({ config, params: request.nextUrl.searchParams, pending, redirectUri: redirectUri() });
  } catch (err) {
    console.error("Sign-in callback failed:", err instanceof Error ? err.message : err);
    // Bulwark ID answered with an error (login_required for a silent
    // sign-in, or the visitor cancelled), or a silent sign-in failed:
    // back to the page, signed out here and in the hint. Only for a sign-in
    // started here, so a crafted link to this route signs nobody out.
    if (pending && (pending.silent || (err instanceof BulwarkIdError && err.reason === "provider"))) {
      session.destroy();
      store.set(HINT_COOKIE, "", clearHintCookieOptions());
      return Response.redirect(`${site}${returnTo}`);
    }
    if (err instanceof BulwarkIdError && (err.reason === "state" || err.reason === "provider")) return errorResponse("Sign-in expired or was started elsewhere. Try again.", 400);
    return errorResponse("Authentication failed", 500);
  }

  try {
    const result = await authorForSignIn(identity, request);
    const name = hintName(identity.name, identity.email) || identity.githubLogin || "Bulwark account";
    session.bwSub = identity.sub;
    session.bwName = name;
    if (result.author) {
      session.authorId = result.author.id;
      session.epoch = result.author.sessionEpoch;
      delete session.noAuthor;
    } else {
      delete session.authorId;
      delete session.epoch;
      session.noAuthor = result.reason;
    }
    await session.save();
    store.set(HINT_COOKIE, encodeHint(name, identity.githubLogin), hintCookieOptions());
    store.set(SSO_TRY_COOKIE, "", { path: "/", maxAge: 0 });
    store.set(SIGNIN_RESTART_COOKIE, "", { path: "/api/v1/auth", maxAge: 0 });
    if (result.reason === "banned" && !pending?.silent) return Response.redirect(`${site}/banned`);
    return Response.redirect(`${site}${returnTo}`);
  } catch (error) {
    console.error("Sign-in failed:", error);
    return errorResponse("Authentication failed", 500);
  }
}
