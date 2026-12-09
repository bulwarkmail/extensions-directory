import Link from "next/link";
import { currentAccount } from "@/lib/auth/session";
import { SECURITY_URL, signInHref } from "@/lib/account-links";

const NO_AUTHOR = {
  no_github: {
    title: "Link GitHub to publish.",
    text: "Publishing needs GitHub linked to your Bulwark account. Link it under Sign-in and security, then sign in again.",
  },
  banned: {
    title: "This account can't publish.",
    text: "The GitHub account linked to your Bulwark account was suspended by the directory staff. If you think that is a mistake, write to the Bulwark Mail team.",
  },
  org: {
    title: "This GitHub account can't sign in.",
    text: "The GitHub account linked to your Bulwark account is an organization in the directory. Link your personal GitHub account instead, then sign in again.",
  },
} as const;

/**
 * Shown on working pages when nobody (or the wrong account) is signed in.
 * A Bulwark account without an author (no GitHub linked) gets told how to
 * link one instead.
 */
export async function SignInPrompt({ title, text, returnTo }: { title: string; text: string; returnTo: string }) {
  const account = await currentAccount();
  if (account && !account.author && account.noAuthor) {
    const msg = NO_AUTHOR[account.noAuthor];
    return (
      <div className="bw-w">
        <div className="dx-msg">
          <h1 className="bw-h2">{msg.title}</h1>
          <p>{msg.text}</p>
          <div className="bw-btns">
            {account.noAuthor !== "banned" ? (
              <a href={SECURITY_URL} className="bw-btn">Link GitHub</a>
            ) : null}
            <a href={signInHref(returnTo)} className="bw-btn bw-btn-ghost">Sign in again</a>
          </div>
        </div>
      </div>
    );
  }
  return (
    <div className="bw-w">
      <div className="dx-msg">
        <h1 className="bw-h2">{title}</h1>
        <p>{text}</p>
        <div className="bw-btns">
          <a href={signInHref(returnTo)} className="bw-btn">Sign in</a>
          <Link href="/" className="bw-btn bw-btn-ghost">Back to the directory</Link>
        </div>
      </div>
    </div>
  );
}
