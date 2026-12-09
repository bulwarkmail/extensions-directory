import { currentAccount, hasRole } from "@/lib/auth/session";
import { jsonResponse, errorResponse } from "@/lib/utils";

// The account the header shows. /api/v2/me is the API endpoint for authors.
export async function GET() {
  const account = await currentAccount();
  if (!account) return errorResponse("Not authenticated", 401);
  const user = account.author;
  return jsonResponse({
    account: { name: account.name, initials: account.initials, noAuthor: account.noAuthor },
    ...(user ? { author: { id: user.id, githubLogin: user.githubLogin, displayName: user.displayName, avatarUrl: user.avatarUrl, bio: user.bio, website: user.website, verified: user.verified } } : {}),
    ...(user && hasRole(user.role, "reviewer") ? { admin: { id: user.id, githubLogin: user.githubLogin, role: user.role } } : {}),
  });
}
