"use client";

import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { ACCOUNT_URL, SECURITY_URL, signInHref } from "@/lib/account-links";

export interface Me {
  account?: {
    name: string;
    initials: string;
    noAuthor: "no_github" | "banned" | "org" | null;
  };
  author?: {
    id: string;
    githubLogin: string;
    displayName: string;
    avatarUrl: string | null;
  };
  admin?: {
    id: string;
    githubLogin: string;
    role: "reviewer" | "admin" | "super_admin";
  };
}

/** Only GitHub's own avatar host is shown; anything else falls back to the initials. */
export function avatarSrc(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" || u.hostname !== "avatars.githubusercontent.com") return null;
    u.searchParams.set("s", "48");
    return u.toString();
  } catch {
    return null;
  }
}

/** The GitHub picture of the author, or the initials when there is none or it fails to load. */
function AccountAvatar({ src, initials }: { src: string | null; initials: string }) {
  const url = avatarSrc(src);
  const [failed, setFailed] = useState<string | null>(null);
  return (
    <span className="dx-acct-initials" aria-hidden>
      {url && failed !== url ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={url} alt="" width={24} height={24} referrerPolicy="no-referrer" onError={() => setFailed(url)} />
      ) : (
        initials
      )}
    </span>
  );
}

/** The menu entries every Bulwark site shows, with the directory's own "Admin" first for staff. */
export function AccountEntries({ me, onChoose, className, role }: { me: Me; onChoose: () => void; className: string; role?: "menuitem" }) {
  const pathname = usePathname();
  return (
    <>
      {me.admin ? (
        <Link href="/admin" className={className} role={role} onClick={onChoose}>
          Admin
        </Link>
      ) : null}
      <a href={ACCOUNT_URL} className={className} role={role} onClick={onChoose}>
        Account
      </a>
      <Link href="/dashboard" className={className} role={role} onClick={onChoose}>
        Extensions
      </Link>
      <a href={SECURITY_URL} className={className} role={role} onClick={onChoose}>
        Sign-in and security
      </a>
      {/* A form post: the sign-out route checks the origin, then sends the
          browser on to the licence portal's sign-out. */}
      <form method="post" action="/api/v1/auth/logout" className="dx-menu-form">
        <input type="hidden" name="returnTo" value={pathname} />
        <button type="submit" className={className} role={role}>
          Sign out
        </button>
      </form>
    </>
  );
}

/**
 * The account control in the nav. Signed out it is a "Sign in" button;
 * signed in it is a ghost button with the initials and first name that opens
 * the account menu. The menu is rendered into <body> so it sits on the page
 * ground with page tokens, not on the field. Keyboard: Enter, Space or
 * ArrowDown open it on the first item, ArrowUp on the last; arrows, Home and
 * End move; Escape and Tab close it and Escape returns focus to the button.
 * On phones the entries are in the open mobile menu instead (nav-header.tsx).
 */
export function UserMenu({ me, loading }: { me: Me | null; loading: boolean }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);
  const pathname = usePathname();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const focusOnOpen = useRef<"first" | "last">("first");
  const menuId = useId();

  const place = () => {
    const r = buttonRef.current?.getBoundingClientRect();
    if (r) setPos({ top: r.bottom, right: Math.max(8, window.innerWidth - r.right) });
  };

  const openMenu = (focus: "first" | "last") => {
    focusOnOpen.current = focus;
    place();
    setOpen(true);
  };

  // Move focus into the menu once it has been placed and rendered.
  const placed = open && pos !== null;
  useEffect(() => {
    if (!placed) return;
    const items = menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]');
    if (items && items.length) (focusOnOpen.current === "last" ? items[items.length - 1] : items[0]).focus();
  }, [placed]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menuRef.current?.contains(t) && !buttonRef.current?.contains(t)) setOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { passive: true });
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place);
    };
  }, [open]);

  // Close when the route changes.
  const [openPath, setOpenPath] = useState(pathname);
  if (openPath !== pathname) {
    setOpenPath(pathname);
    setOpen(false);
  }

  const close = (refocus: boolean) => {
    setOpen(false);
    if (refocus) buttonRef.current?.focus();
  };

  const onButtonKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      openMenu(e.key === "ArrowUp" ? "last" : "first");
    }
  };

  const onMenuKey = (e: React.KeyboardEvent) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    const go = (n: number) => {
      e.preventDefault();
      items[(n + items.length) % items.length]?.focus();
    };
    if (e.key === "ArrowDown") go(i + 1);
    else if (e.key === "ArrowUp") go(i - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(items.length - 1);
    else if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") close(false);
  };

  if (loading) {
    // Holds the place of the account control without a pulsing skeleton.
    return <span className="bw-iconbtn bw-nav-desk" aria-hidden style={{ visibility: "hidden" }} />;
  }

  if (!me?.account) {
    return (
      <a href={signInHref(pathname)} className="bw-btn bw-btn-ghost bw-btn-sm bw-nav-desk">
        Sign in
      </a>
    );
  }

  const { name, initials } = me.account;
  const firstName = name.trim().split(/\s+/)[0] ?? "";

  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="bw-btn bw-btn-ghost bw-btn-sm bw-nav-desk dx-acct-btn"
        onClick={() => (open ? setOpen(false) : openMenu("first"))}
        onKeyDown={onButtonKey}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={`Account menu for ${name}`}
      >
        <AccountAvatar src={me.author?.avatarUrl ?? null} initials={initials} />
        <span className="dx-acct-name">{firstName}</span>
      </button>

      {open && pos
        ? createPortal(
            <div
              ref={menuRef}
              id={menuId}
              className="dx-menu"
              role="menu"
              aria-label="Account"
              style={{ top: pos.top, right: pos.right }}
              onKeyDown={onMenuKey}
            >
              <div className="dx-menu-who">Signed in as {name}</div>
              <AccountEntries me={me} className="dx-menu-item" role="menuitem" onChoose={() => close(true)} />
            </div>,
            document.body
          )
        : null}
    </>
  );
}
