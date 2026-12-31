import { matchAcceptLanguage } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  localeCookieHeader,
  parseLocaleCookie,
  parseLocaleHint,
  parseXFacebookLocale,
  resolveLocale,
  resolvePersistentLocale,
  sanitizeReturnTo,
} from "./locale";

/**
 * Display locale resolution: cookie > canonical URL hint > X-Facebook-Locale > Accept-Language > en, including
 * zh mapping and base-language matching. Durable seeding deliberately excludes the URL hint.
 */

const request = (headers: Record<string, string>, path = "/signin") =>
  new Request(`http://localhost${path}`, { headers });

describe("resolveLocale prefers cookie, then URL hint, then passive signals", () => {
  it("prefers the cookie over Accept-Language", () => {
    expect(resolveLocale(request({ cookie: "mw_locale=ja", "accept-language": "zh-TW" }))).toBe(
      "ja",
    );
  });

  it("falls to Accept-Language without a cookie", () => {
    expect(resolveLocale(request({ "accept-language": "zh-TW" }))).toBe("zh-Hant");
  });

  it.each(["en", "ja", "zh-Hans", "zh-Hant"] as const)(
    "accepts the canonical %s URL hint ahead of crawler and browser headers",
    (locale) => {
      expect(
        resolveLocale(
          request(
            { "x-facebook-locale": "ja_JP", "accept-language": "zh-TW" },
            `/signin?locale=${locale}`,
          ),
        ),
      ).toBe(locale);
    },
  );

  it("keeps an explicit app cookie above the URL hint", () => {
    expect(resolveLocale(request({ cookie: "mw_locale=en" }, "/signin?locale=ja"))).toBe("en");
  });

  it.each([
    ["missing", "/signin"],
    ["empty", "/signin?locale="],
    ["duplicate", "/signin?locale=ja&locale=zh-Hant"],
    ["alias", "/signin?locale=zh-TW"],
    ["case mismatch", "/signin?locale=JA"],
    ["unknown", "/signin?locale=ko"],
  ])("ignores a %s URL hint and continues the passive chain", (_case, path) => {
    expect(resolveLocale(request({ "accept-language": "zh-TW" }, path))).toBe("zh-Hant");
  });

  it("excludes the URL hint from durable locale seeding", () => {
    expect(
      resolvePersistentLocale(
        request({ "x-facebook-locale": "ja_JP", "accept-language": "zh-TW" }, "/?locale=en"),
      ),
    ).toBe("ja");
    expect(resolvePersistentLocale(request({ cookie: "mw_locale=en" }, "/?locale=ja"))).toBe("en");
  });

  it("base-language-matches region variants (en-US→en, ja-JP→ja)", () => {
    expect(resolveLocale(request({ "accept-language": "en-US" }))).toBe("en");
    expect(resolveLocale(request({ "accept-language": "ja-JP" }))).toBe("ja");
  });

  it("keeps detecting past an invalid cookie value", () => {
    expect(resolveLocale(request({ cookie: "mw_locale=fr", "accept-language": "zh-TW" }))).toBe(
      "zh-Hant",
    );
    expect(resolveLocale(request({ cookie: "mw_locale=xx" }))).toBe("en");
  });

  it("maps Chinese script and region tags to the canonical script locales", () => {
    for (const tag of ["zh", "zh-CN", "zh-SG", "zh-Hans", "zh-Hans-TW"]) {
      expect(resolveLocale(request({ "accept-language": tag }))).toBe("zh-Hans");
    }
    for (const tag of ["zh-TW", "zh-HK", "zh-MO", "zh-Hant", "zh-Hant-CN"]) {
      expect(resolveLocale(request({ "accept-language": tag }))).toBe("zh-Hant");
    }
  });

  it("lands unsupported languages (ko) and no signal on en", () => {
    expect(resolveLocale(request({ "accept-language": "ko" }))).toBe("en");
    expect(resolveLocale(request({}))).toBe("en");
  });
});

describe("parseLocaleHint", () => {
  it.each(["en", "ja", "zh-Hans", "zh-Hant"] as const)(
    "returns the canonical %s value",
    (locale) => {
      expect(parseLocaleHint(`http://localhost/?locale=${locale}`)).toBe(locale);
    },
  );

  it.each([
    "http://localhost/",
    "http://localhost/?locale=",
    "http://localhost/?locale=ja&locale=ja",
    "http://localhost/?locale=zh-TW",
    "http://localhost/?locale=JA",
  ])("fails closed for %s", (url) => {
    expect(parseLocaleHint(url)).toBeNull();
  });
});

describe("X-Facebook-Locale: FB re-scrape of each og:locale:alternate", () => {
  it("maps every og:locale value back to its SupportedLocale", () => {
    expect(parseXFacebookLocale("en_US")).toBe("en");
    expect(parseXFacebookLocale("ja_JP")).toBe("ja");
    expect(parseXFacebookLocale("zh_CN")).toBe("zh-Hans");
    expect(parseXFacebookLocale("zh_TW")).toBe("zh-Hant");
  });

  it("ignores unknown values (fr_FR, empty, junk)", () => {
    expect(parseXFacebookLocale("fr_FR")).toBeNull();
    expect(parseXFacebookLocale("")).toBeNull();
    expect(parseXFacebookLocale("ja")).toBeNull();
    expect(parseXFacebookLocale(null)).toBeNull();
  });

  it("resolves the header locale for a cookieless crawler request", () => {
    expect(resolveLocale(request({ "x-facebook-locale": "ja_JP" }))).toBe("ja");
    expect(resolveLocale(request({ "x-facebook-locale": "zh_TW" }))).toBe("zh-Hant");
  });

  it("keeps a valid cookie (a human's explicit choice) above the header", () => {
    expect(resolveLocale(request({ cookie: "mw_locale=en", "x-facebook-locale": "ja_JP" }))).toBe(
      "en",
    );
  });

  it("beats Accept-Language when both are present", () => {
    expect(
      resolveLocale(request({ "x-facebook-locale": "ja_JP", "accept-language": "zh-TW" })),
    ).toBe("ja");
  });

  it("falls through an unknown header value to Accept-Language, then en", () => {
    expect(
      resolveLocale(request({ "x-facebook-locale": "fr_FR", "accept-language": "zh-TW" })),
    ).toBe("zh-Hant");
    expect(resolveLocale(request({ "x-facebook-locale": "fr_FR" }))).toBe("en");
  });
});

describe("matchAcceptLanguage — q-value ordering", () => {
  it("honours q weights (higher first)", () => {
    expect(matchAcceptLanguage("fr;q=0.8, ja;q=0.9")).toBe("ja");
  });

  it("skips unsupported entries and picks the next supported one", () => {
    expect(matchAcceptLanguage("ko, fr;q=0.8, zh-Hant;q=0.5")).toBe("zh-Hant");
  });

  it("treats the wildcard as no signal", () => {
    expect(matchAcceptLanguage("*")).toBeNull();
    expect(matchAcceptLanguage("*, es;q=0.3, en;q=0.2")).toBe("en");
  });

  it("returns null for an empty / missing header", () => {
    expect(matchAcceptLanguage(null)).toBeNull();
    expect(matchAcceptLanguage("  ")).toBeNull();
  });
});

describe("parseLocaleCookie", () => {
  it("finds mw_locale among other cookies", () => {
    expect(parseLocaleCookie("a=1; mw_locale=zh-Hans; b=2")).toBe("zh-Hans");
  });

  it("rejects unsupported values", () => {
    expect(parseLocaleCookie("mw_locale=zz")).toBeNull();
    expect(parseLocaleCookie("mw_locale=fr")).toBeNull();
    expect(parseLocaleCookie("mw_locale=es")).toBeNull();
    expect(parseLocaleCookie("mw_locale=")).toBeNull();
    expect(parseLocaleCookie(null)).toBeNull();
  });

  it("keeps zh-Hant as an explicit canonical cookie value", () => {
    expect(parseLocaleCookie("mw_locale=zh-Hant")).toBe("zh-Hant");
  });
});

// Both faces' homes (ADR-0240): every refusing branch returns the fallback it was handed, never a fixed `/`.
describe.each(["/org", "/"])(
  "sanitizeReturnTo refuses open redirects (fallback %s)",
  (fallback) => {
    it("keeps same-origin relative paths", () => {
      expect(sanitizeReturnTo("/signin?mode=signup", fallback)).toBe("/signin?mode=signup");
      expect(sanitizeReturnTo("/org/signin", fallback)).toBe("/org/signin");
    });

    it("refuses absolute / protocol-relative / backslash forms", () => {
      expect(sanitizeReturnTo("https://evil.example/", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("//evil.example", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("/\\evil.example", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("javascript:alert(1)", fallback)).toBe(fallback);
    });

    it("refuses C0 control chars — browsers strip tab/newline in URL parsing, so /\\t/evil would become //evil", () => {
      expect(sanitizeReturnTo("/\t/evil.example", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("/\n/evil.example", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("/\r/evil.example", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("/\t\\evil.example", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("/a\u0000b", fallback)).toBe(fallback);
      expect(sanitizeReturnTo("/a\u007fb", fallback)).toBe(fallback);
    });

    it("returns the fallback for empty or non-string values", () => {
      expect(sanitizeReturnTo("", fallback)).toBe(fallback);
      expect(sanitizeReturnTo(null, fallback)).toBe(fallback);
      expect(sanitizeReturnTo(undefined, fallback)).toBe(fallback);
    });
  },
);

describe("localeCookieHeader", () => {
  it("sets a one-year Lax httpOnly cookie at Path=/", () => {
    const header = localeCookieHeader("ja");
    expect(header).toContain("mw_locale=ja");
    expect(header).toContain("Path=/");
    expect(header).toContain("Max-Age=31536000");
    expect(header).toContain("SameSite=Lax");
    expect(header).toContain("HttpOnly");
  });
});
