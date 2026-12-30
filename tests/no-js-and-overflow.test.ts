// Pages work without JavaScript (home search, screenshot links, mobile menu)
// and long unbroken author text wraps cleanly on narrow screens.
import fs from "fs";
import path from "path";
import { createElement } from "react";
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: () => {} }),
  usePathname: () => "/",
}));
vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({ setTheme: () => {}, resolvedTheme: "light" }),
}));

const { SearchBar } = await import("@/components/search-bar");
const { ScreenshotGallery } = await import("@/components/screenshot-gallery");
const { NavHeader } = await import("@/components/nav-header");

describe("no-JS progressive enhancement and long-text wrapping", () => {
  it("submits the home SearchBar to /search?q=... without JavaScript", () => {
    const html = renderToStaticMarkup(createElement(SearchBar, { onField: true }));
    expect(html).toContain('action="/search"');
    expect(html).toContain('method="get"');
    expect(html).toContain('name="q"');
  });

  it("renders screenshot thumbnails as real links so they open without JavaScript", () => {
    const html = renderToStaticMarkup(createElement(ScreenshotGallery, {
      pictures: [{ key: "1", src: "/api/v1/files/media/demo/shot-1234567890ab.webp", alt: "Demo shot", caption: null }],
    }));
    expect(html).toContain('<a href="/api/v1/files/media/demo/shot-1234567890ab.webp"');
  });

  it("provides a noscript mobile menu in NavHeader for phones without JavaScript", () => {
    const html = renderToStaticMarkup(createElement(NavHeader));
    expect(html).toContain("<noscript>");
    expect(html).toContain("bw-nav-noscript");
    expect(html).toContain('href="/plugins"');
    expect(html).toContain('href="/search"');
  });

  it("wraps long unbroken prose, reviews, cards, notes, and inline code on phones", () => {
    const css = fs.readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8");
    expect(css).toMatch(/\.ext-prose\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.dx-review\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.bw-note\s*\{[^}]*overflow-wrap:\s*anywhere/);
    expect(css).toMatch(/\.dx-card\s+\.bw-tile-text[\s\S]*overflow-wrap:\s*anywhere/);
  });
});
