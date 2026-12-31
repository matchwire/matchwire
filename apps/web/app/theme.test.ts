import { describe, expect, it } from "vitest";
import { clearThemeCookieString, parseThemeCookie, themeCookieString } from "./theme";

/**
 * The `mw_theme` cookie contract: the single parse both the root loader
 * (Cookie header) and the client toggle (`document.cookie`) rely on, and the
 * exact write strings the toggle emits.
 */

describe("parseThemeCookie", () => {
  it("finds a pinned value among other cookies", () => {
    expect(parseThemeCookie("a=1; mw_theme=dark; b=2")).toBe("dark");
    expect(parseThemeCookie("mw_theme=light")).toBe("light");
    expect(parseThemeCookie("mw_theme = light ")).toBe("light");
  });

  it("returns null for a missing header, missing pair, empty, auto, and junk", () => {
    expect(parseThemeCookie(null)).toBeNull();
    expect(parseThemeCookie("")).toBeNull();
    expect(parseThemeCookie("a=1; b=2")).toBeNull();
    expect(parseThemeCookie("mw_theme=")).toBeNull();
    expect(parseThemeCookie("mw_theme=auto")).toBeNull();
    expect(parseThemeCookie("mw_theme=DARK")).toBeNull();
    expect(parseThemeCookie("not-mw_theme=dark")).toBeNull();
  });
});

describe("theme cookie write strings", () => {
  it("pins for a year with Lax, and Secure only in https contexts", () => {
    expect(themeCookieString("dark", false)).toBe(
      "mw_theme=dark; Path=/; Max-Age=31536000; SameSite=Lax",
    );
    expect(themeCookieString("light", true)).toBe(
      "mw_theme=light; Path=/; Max-Age=31536000; SameSite=Lax; Secure",
    );
  });

  it("clears with the same Path and Max-Age=0", () => {
    expect(clearThemeCookieString(false)).toBe("mw_theme=; Path=/; Max-Age=0; SameSite=Lax");
    expect(clearThemeCookieString(true)).toBe("mw_theme=; Path=/; Max-Age=0; SameSite=Lax; Secure");
  });
});
