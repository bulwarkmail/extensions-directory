// The state, nonce and PKCE verifier of a sign-in in progress, sealed into a
// short-lived cookie of its own so that it never depends on the session
// (which a missing bw_account hint ends).
import { sealData, unsealData } from "iron-session";
import { cookies } from "next/headers";
import type { PendingLogin } from "./bulwark-id";
import { sessionSecret } from "./session";

export const PENDING_COOKIE = "ext_signin_pending";
const TTL = 600;

export async function savePendingLogin(pending: PendingLogin): Promise<void> {
  const sealed = await sealData(pending, { password: sessionSecret(), ttl: TTL });
  (await cookies()).set(PENDING_COOKIE, sealed, { path: "/api/v1/auth", maxAge: TTL, httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
}

/** The pending sign-in, or null; the cookie is removed either way, so a state is used once. */
export async function takePendingLogin(): Promise<PendingLogin | null> {
  const store = await cookies();
  const sealed = store.get(PENDING_COOKIE)?.value;
  store.set(PENDING_COOKIE, "", { path: "/api/v1/auth", maxAge: 0, httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production" });
  if (!sealed) return null;
  try {
    const data = await unsealData<Partial<PendingLogin>>(sealed, { password: sessionSecret(), ttl: TTL });
    if (typeof data.state !== "string" || typeof data.nonce !== "string" || typeof data.verifier !== "string" || typeof data.returnTo !== "string") return null;
    return { state: data.state, nonce: data.nonce, verifier: data.verifier, returnTo: data.returnTo, silent: data.silent === true };
  } catch {
    return null;
  }
}
