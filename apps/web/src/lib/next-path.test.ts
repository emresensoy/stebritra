import { describe, expect, it } from "vitest";
import { googleStartHref, safeNextPath, signinHref } from "./next-path";

describe("safeNextPath", () => {
  it.each(["/", "/listings", "/listings/42?tab=photos#top", "/orders/abc", "/account"])("keeps %s", (p) => {
    expect(safeNextPath(p)).toBe(p);
  });

  it.each([
    ["missing", null],
    ["non-string", 42],
    ["empty", ""],
    ["absolute URL", "https://evil.example/"],
    ["scheme", "javascript:alert(1)"],
    ["protocol-relative", "//evil.example"],
    ["backslash", "/\\evil.example"],
    ["tab", "/\t/evil.example"],
    ["newline", "/\n/evil.example"],
    ["space", "/ /evil.example"],
    ["relative without slash", "listings"],
    ["too long", "/" + "a".repeat(512)],
    ["sign-in page", "/signin"],
    ["sign-in page with query", "/signin?next=/x"],
    ["auth pages", "/auth/verify?token=x"],
  ])("rejects %s", (_name, value) => {
    expect(safeNextPath(value)).toBeUndefined();
  });

  it("does not confuse prefixes with the auth pages", () => {
    expect(safeNextPath("/signing-up")).toBe("/signing-up");
    expect(safeNextPath("/authors")).toBe("/authors");
  });
});

describe("hrefs", () => {
  it("passes a safe next through, URL-encoded", () => {
    expect(signinHref("/listings/1?x=a&y=b")).toBe("/signin?next=%2Flistings%2F1%3Fx%3Da%26y%3Db");
    expect(googleStartHref("/orders")).toBe("/api/auth/google/start?next=%2Forders");
  });

  it("drops an unsafe or missing next", () => {
    expect(signinHref("//evil.example")).toBe("/signin");
    expect(signinHref()).toBe("/signin");
    expect(googleStartHref("https://evil.example")).toBe("/api/auth/google/start");
  });
});
