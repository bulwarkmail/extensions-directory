// Run: npx vitest run tests/return-to.test.ts
//
// Sign-in and sign-out only ever send the browser to a path on this site.
import { describe, expect, it } from "vitest";
import { safeReturnTo } from "@/lib/auth/return-to";

describe("returnTo", () => {
  it.each(["/", "/dashboard", "/extension/jitsi-meet?tab=versions", "/search?q=a%2Fb"])("keeps the path %j", (path) => {
    expect(safeReturnTo(path)).toBe(path);
  });

  it.each([
    ["another host", "https://evil.test/"],
    ["a protocol-relative URL", "//evil.test/"],
    ["a backslash the browser reads as a slash", "/\\evil.test"],
    ["a backslash further in", "/a/..\\..\\evil.test"],
    ["a tab the browser drops", "/\t/evil.test"],
    ["a line end", "/x\r\nSet-Cookie: a=b"],
    ["a relative path", "dashboard"],
    ["javascript:", "javascript:alert(1)"],
    ["the sign-in route itself", "/api/v1/auth/login?returnTo=/"],
    ["an API path", "/api"],
    ["nothing", ""],
    ["null", null],
  ])("refuses %s", (_name, value) => {
    expect(safeReturnTo(value, "/fallback")).toBe("/fallback");
  });

  it("cuts very long paths", () => {
    expect(safeReturnTo("/" + "a".repeat(900))).toHaveLength(500);
  });
});
