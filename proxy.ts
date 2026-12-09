import { NextResponse, type NextRequest } from "next/server";
import { unsealData } from "iron-session";
import { HINT_COOKIE, SSO_TRY_COOKIE, ssoTryCookieOptions } from "@/lib/auth/account-hint";
import { ownSecret } from "@/lib/auth/secrets";
import { silentSignInPath, wantsSilentSignIn } from "@/lib/auth/silent-sign-in";

// Runs before page requests (the matcher leaves out the API, Next's files
// and prefetches). Its one job: the silent sign-in of lib/auth/silent-sign-in.ts.

const SESSION_COOKIE = "ext_author_session";

/** The session cookie opens and names a Bulwark account. */
async function hasSession(request: NextRequest): Promise<boolean> {
  const sealed = request.cookies.get(SESSION_COOKIE)?.value;
  if (!sealed) return false;
  try {
    const data = await unsealData<{ bwSub?: unknown }>(sealed, { password: ownSecret("AUTHOR_SESSION_SECRET"), ttl: 14 * 24 * 3600 });
    return typeof data.bwSub === "string" && data.bwSub.length > 0;
  } catch {
    return false;
  }
}

export async function proxy(request: NextRequest) {
  if (!process.env.BULWARK_ID_ISSUER || !process.env.BULWARK_ID_CLIENT_ID) return NextResponse.next();
  const hint = request.cookies.get(HINT_COOKIE)?.value;
  // Cheap checks first; the session cookie is only opened when there is a hint.
  const base = { method: request.method, pathname: request.nextUrl.pathname, headers: request.headers, hint, tried: request.cookies.has(SSO_TRY_COOKIE) };
  if (!wantsSilentSignIn({ ...base, hasSession: false })) return NextResponse.next();
  if (await hasSession(request)) return NextResponse.next();
  const site = (process.env.NEXT_PUBLIC_SITE_URL || request.nextUrl.origin).replace(/\/+$/, "");
  const response = NextResponse.redirect(`${site}${silentSignInPath(request.nextUrl.pathname, request.nextUrl.search)}`);
  response.cookies.set(SSO_TRY_COOKIE, "1", ssoTryCookieOptions());
  return response;
}

export const config = {
  matcher: [
    {
      source: "/((?!api/|_next/static|_next/image|\.well-known/|icon.svg|favicon.ico).*)",
      missing: [
        { type: "header", key: "next-router-prefetch" },
        { type: "header", key: "purpose", value: "prefetch" },
      ],
    },
  ],
};
