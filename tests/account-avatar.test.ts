import { describe, expect, it } from "vitest";
import { avatarSrc } from "@/components/user-menu";

describe("account button avatar", () => {
  it("shows the author's GitHub picture at the button's size", () => {
    expect(avatarSrc("https://avatars.githubusercontent.com/u/1234")).toBe("https://avatars.githubusercontent.com/u/1234?s=48");
  });

  it("falls back to the initials for anything that isn't GitHub's avatar host", () => {
    for (const url of [null, "", "http://avatars.githubusercontent.com/u/1", "https://evil.example/u/1", "https://avatars.githubusercontent.com.evil.example/u/1", "javascript:alert(1)", "not a url"]) {
      expect(avatarSrc(url)).toBeNull();
    }
  });
});
