// UTC date formatting across time zones, bounded daily download dedup, and search trimming.
import { beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { seed } from "./fixtures/seed";
import { db } from "@/lib/db/client";
import { extensionVersions } from "@/lib/db/schema";
import { formatBytes, formatDate } from "@/lib/utils";
import { recordDownload } from "@/lib/downloads";
import { listExtensions } from "@/lib/catalog";

beforeAll(seed);

describe("formatDate, formatBytes, downloads, and search", () => {
  it("formats dates in UTC regardless of TZ and handles large or negative byte counts", () => {
    const prevTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
    try {
      expect(formatDate("2026-06-01T00:30:00.000Z")).toBe("Jun 1, 2026");
    } finally {
      if (prevTz === undefined) delete process.env.TZ;
      else process.env.TZ = prevTz;
    }
    expect(formatBytes(2 * 1024 ** 3)).toBe("2 GB");
    expect(formatBytes(-5)).toBe("0 B");
  });

  it("bounds download deduplication to the current UTC day", () => {
    const ver = db.select().from(extensionVersions).where(eq(extensionVersions.extensionId, "ext-jitsi")).get()!;
    const mkReq = () => new Request("https://extensions.example.org/api/v1/bundle/jitsi-meet/1.0.0", {
      headers: { "x-real-ip": "198.51.100.77" },
    });
    // Record on day 2 first (e.g. before a clock step back), then day 1.
    expect(recordDownload(mkReq(), "ext-jitsi", ver.id, new Date("2026-06-02T01:00:00Z"))).toBe(true);
    expect(recordDownload(mkReq(), "ext-jitsi", ver.id, new Date("2026-06-01T23:00:00Z"))).toBe(true);
    // Same UTC day still deduplicates.
    expect(recordDownload(mkReq(), "ext-jitsi", ver.id, new Date("2026-06-01T23:30:00Z"))).toBe(false);
  });

  it("trims leading and trailing whitespace in catalog search queries", () => {
    const res = listExtensions({ q: "  jitsi  " });
    expect(res.rows.some((r) => r.e.slug === "jitsi-meet")).toBe(true);
  });
});
