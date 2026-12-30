// Archived extension pages stay accessible (matching version pages) and
// malformed percent-encoding returns 404 / null instead of throwing URIError.
import { beforeAll, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { seed } from "./fixtures/seed";
import { parseRepoUrl } from "@/lib/sources";
import { extensionOr404, setArchived } from "@/lib/lifecycle";

const NOT_FOUND = Symbol("NEXT_NOT_FOUND");
vi.mock("next/navigation", () => ({
  notFound: () => { throw NOT_FOUND; },
}));
vi.mock("@/lib/auth/session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/session")>()),
  currentAccount: async () => null,
}));

const { default: ExtensionDetailPage } = await import("@/app/extension/[slug]/page");
const { default: VersionPage, generateMetadata: versionMeta } = await import("@/app/extension/[slug]/versions/[version]/page");

beforeAll(seed);

describe("URL decoding and archived extension pages", () => {
  it("returns null instead of throwing URIError on malformed percent-encoding in repo URLs", () => {
    expect(parseRepoUrl("https://github.com/alice/bad%ZZrepo")).toBeNull();
  });

  it("returns notFound instead of throwing URIError on malformed version URLs", async () => {
    await expect(versionMeta({ params: Promise.resolve({ slug: "jitsi-meet", version: "%E0%A4%A" }) }))
      .resolves.toMatchObject({ title: "jitsi-meet %E0%A4%A" });
    await expect(VersionPage({ params: Promise.resolve({ slug: "jitsi-meet", version: "%E0%A4%A" }) }))
      .rejects.toBe(NOT_FOUND);
  });

  it("renders archived extensions with an archived notice instead of 404", async () => {
    const ext = extensionOr404("jitsi-meet");
    await setArchived(ext, true, { kind: "author", id: "author-alice" });
    try {
      const node = await ExtensionDetailPage({ params: Promise.resolve({ slug: "jitsi-meet" }) });
      const html = renderToStaticMarkup(node);
      expect(html).toContain("archived by its author");
      expect(html).toContain("Jitsi Meet");
    } finally {
      await setArchived(extensionOr404("jitsi-meet"), false, { kind: "author", id: "author-alice" });
    }
  });
});
