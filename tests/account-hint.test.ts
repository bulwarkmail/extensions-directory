// Run: npx vitest run tests/account-hint.test.ts
//
// The bw_account hint every Bulwark site reads: its value format, the
// attributes it is written with, and that it never carries an email address.
import { describe, expect, it } from "vitest";
import {
  clearHintCookieOptions, decodeHint, encodeHint, hintCookieOptions, hintDomain, hintEnforced, hintName, initials,
} from "@/lib/auth/account-hint";

const b64 = (json: string) => Buffer.from(json, "utf8").toString("base64url");

describe("hint value", () => {
  it("is base64url JSON without padding, with v, n and g", () => {
    const value = encodeHint("Jürgen Ölmann", "joelmann");
    expect(value).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(JSON.parse(Buffer.from(value, "base64url").toString("utf8"))).toEqual({ v: 1, n: "Jürgen Ölmann", g: "joelmann" });
  });

  it("leaves g out without a GitHub login", () => {
    expect(JSON.parse(Buffer.from(encodeHint("Ada"), "base64url").toString("utf8"))).toEqual({ v: 1, n: "Ada" });
  });

  it("decodes what it encodes", () => {
    expect(decodeHint(encodeHint("Ada Lovelace", "ada"))).toEqual({ v: 1, n: "Ada Lovelace", g: "ada" });
  });

  it.each([
    ["nothing", ""],
    ["not base64 JSON", "%%%"],
    ["another version", b64('{"v":2,"n":"x"}')],
    ["a name that is no string", b64('{"v":1,"n":5}')],
    ["null", b64("null")],
  ])("refuses %s", (_name, value) => {
    expect(decodeHint(value)).toBeNull();
  });

  it("drops a g that is no string", () => {
    expect(decodeHint(b64('{"v":1,"n":"x","g":{"evil":1}}'))).toEqual({ v: 1, n: "x" });
  });
});

describe("hint name", () => {
  it("is the name claim when there is one", () => {
    expect(hintName("  Ada Lovelace ", "ada@example.com")).toBe("Ada Lovelace");
  });

  it("falls back to the part of the email before the @, never the address", () => {
    expect(hintName("", "ada.l@example.com")).toBe("ada.l");
    expect(hintName(null, "ada.l@example.com")).not.toContain("@");
  });

  it("is cut to 60 characters", () => {
    expect(hintName("x".repeat(80), null)).toHaveLength(60);
  });
});

describe("initials", () => {
  it.each([
    ["Ada Lovelace", "AL"],
    ["ada", "A"],
    ["  jürgen von ölmann ", "JÖ"],
    ["", ""],
  ])("%j gives %j", (name, expected) => {
    expect(initials(name)).toBe(expected);
  });
});

describe("cookie attributes", () => {
  it("on bulwarkmail.org: the whole domain, Secure, Lax, 14 days, readable by scripts", () => {
    expect(hintCookieOptions(undefined, "https://extensions.bulwarkmail.org")).toEqual({
      domain: "bulwarkmail.org", path: "/", maxAge: 1209600, sameSite: "lax", secure: true, httpOnly: false,
    });
    expect(hintEnforced("https://extensions.bulwarkmail.org")).toBe(true);
  });

  it("in development: host-only and not Secure, and sessions don't follow it", () => {
    expect(hintCookieOptions(undefined, "http://localhost:3001")).toEqual({ path: "/", maxAge: 1209600, sameSite: "lax", secure: false, httpOnly: false });
    expect(hintEnforced("http://localhost:3001")).toBe(false);
  });

  it("is cleared with the same domain and path and Max-Age 0", () => {
    expect(clearHintCookieOptions("https://extensions.bulwarkmail.org")).toMatchObject({ domain: "bulwarkmail.org", path: "/", maxAge: 0 });
  });

  it.each(["https://bulwarkmail.org.evil.test", "https://evilbulwarkmail.org", "not a url", ""])("%j is not the Bulwark domain", (site) => {
    expect(hintDomain(site)).toBeUndefined();
  });
});
