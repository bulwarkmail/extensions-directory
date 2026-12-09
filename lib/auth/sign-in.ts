// The author row for a Bulwark account sign-in. Authors are keyed by their
// GitHub account id, which Bulwark ID passes on when the account has GitHub
// linked: found by that id, created on first sign-in, profile refreshed on
// later ones. Organization rows are never matched, so nobody gets a session
// as an organization. An account without GitHub linked gets no author.
import { and, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db/client";
import { authors } from "@/lib/db/schema";
import { audit } from "@/lib/audit";
import type { BulwarkIdentity } from "./bulwark-id";
import { isBanned } from "./guard";

export type Author = typeof authors.$inferSelect;

/** Why a Bulwark account signed in without an author. */
export type NoAuthorReason = "no_github" | "banned" | "org";

export type SignInResult = { author: Author; reason?: undefined } | { author: null; reason: NoAuthorReason };

export function githubAvatar(githubId: number): string {
  return `https://avatars.githubusercontent.com/u/${githubId}`;
}

/** The author for the identity, or why there is none (no GitHub linked, a banned author, an organization). */
export async function authorForSignIn(identity: BulwarkIdentity, request?: Request): Promise<SignInResult> {
  const { githubId, githubLogin } = identity;
  if (githubId === null || githubLogin === null) return { author: null, reason: "no_github" };
  const now = new Date();
  const taken = db.select({ id: authors.id }).from(authors).where(and(eq(authors.githubId, githubId), eq(authors.kind, "org"))).get();
  if (taken) return { author: null, reason: "org" };
  const displayName = identity.name || githubLogin;
  let author = db.select().from(authors).where(and(eq(authors.githubId, githubId), eq(authors.kind, "user"))).get();
  // One Bulwark account belongs to one author: when the account's GitHub link
  // changed, the author it pointed at before lets go of it.
  db.update(authors).set({ bulwarkSub: null }).where(and(eq(authors.bulwarkSub, identity.sub), author ? ne(authors.id, author.id) : undefined)).run();
  if (!author) {
    author = db.insert(authors).values({
      githubId, githubLogin, displayName, avatarUrl: githubAvatar(githubId), email: identity.email,
      bulwarkSub: identity.sub, createdAt: now, updatedAt: now,
    }).returning().get();
    await audit({ kind: "author", id: author.id }, "author.sign_up", { kind: "author", id: author.id }, { login: githubLogin }, request);
  } else {
    // GitHub logins can be renamed; keep the profile current.
    author = db.update(authors)
      .set({ githubLogin, displayName, avatarUrl: githubAvatar(githubId), email: identity.email ?? author.email, bulwarkSub: identity.sub, updatedAt: now })
      .where(eq(authors.id, author.id)).returning().get();
  }
  if (isBanned(author)) return { author: null, reason: "banned" };
  return { author };
}
