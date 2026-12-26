import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ExtensionCard } from "@/components/extension-card";

const card = (bannerPath: string | null) => renderToStaticMarkup(createElement(ExtensionCard, {
  slug: "flights", name: "Flights", type: "plugin", description: "d", iconPath: "media/flights/icon.webp", bannerPath, author: null, totalDownloads: 1, featured: false,
}));
const banner = (html: string) => /<div class="dx-card-banner">(.*?)<\/div>/.exec(html)![1];

describe("the banner on an extension card", () => {
  it("is the author's banner", () => {
    expect(banner(card("media/flights/banner.webp"))).toContain('src="/api/v1/files/media/flights/banner.webp"');
  });

  it("is the icon when the author gave none, so the cards of a row stay in line", () => {
    expect(banner(card(null))).toContain('src="/api/v1/files/media/flights/icon.webp"');
  });
});
