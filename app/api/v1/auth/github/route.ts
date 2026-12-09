import { NextRequest } from "next/server";
import { siteUrl } from "@/lib/auth/bulwark-id";
import { safeReturnTo } from "@/lib/auth/return-to";

// The old "Sign in with GitHub" start. Sign-in goes through the Bulwark
// account now (which offers GitHub); old links land there.
export async function GET(request: NextRequest) {
  const returnTo = safeReturnTo(request.nextUrl.searchParams.get("returnTo"));
  return Response.redirect(`${siteUrl()}/api/v1/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
}
