import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SUPPORTED_LOCALES, type SupportedLocale } from "./config";
import { OG_FALLBACK } from "./og";
import { ogImageOrigin, ogImageUrl, ogMeta, resetOgWarnings } from "./og.server";

const LOCALES_DIR = fileURLToPath(new URL("../locales", import.meta.url));

/** The production origin — used as a fixed test origin so value pins stay byte-identical to current prod. */
const PROD_ORIGIN = "https://app.matchwire.ai";

const catalogOg = (locale: SupportedLocale): { title: string; description: string } =>
  (
    JSON.parse(readFileSync(join(LOCALES_DIR, locale, "common.json"), "utf8")) as {
      og: { title: string; description: string };
    }
  ).og;

describe("ogMeta", () => {
  it.each(SUPPORTED_LOCALES)("%s: title/description come from the common:og catalog", (locale) => {
    const meta = ogMeta(locale, PROD_ORIGIN);
    const expected = catalogOg(locale);
    expect(meta.ogTitle).toBe(expected.title);
    expect(meta.ogDescription).toBe(expected.description);
  });

  it("declares the resolved og:locale plus the other three as alternates", () => {
    expect(ogMeta("en", PROD_ORIGIN).ogLocale).toBe("en_US");
    expect(ogMeta("en", PROD_ORIGIN).ogLocaleAlternates).toEqual(["ja_JP", "zh_CN", "zh_TW"]);
    expect(ogMeta("ja", PROD_ORIGIN).ogLocale).toBe("ja_JP");
    expect(ogMeta("ja", PROD_ORIGIN).ogLocaleAlternates).toEqual(["en_US", "zh_CN", "zh_TW"]);
    expect(ogMeta("zh-Hans", PROD_ORIGIN).ogLocale).toBe("zh_CN");
    expect(ogMeta("zh-Hant", PROD_ORIGIN).ogLocale).toBe("zh_TW");
  });

  it("puts og:image on the given origin — en on the historical file, others per lowercased locale", () => {
    expect(ogMeta("en", PROD_ORIGIN).ogImageUrl).toBe("https://app.matchwire.ai/og-image.png");
    expect(ogMeta("ja", PROD_ORIGIN).ogImageUrl).toBe("https://app.matchwire.ai/og-image-ja.png");
    expect(ogMeta("zh-Hans", PROD_ORIGIN).ogImageUrl).toBe(
      "https://app.matchwire.ai/og-image-zh-hans.png",
    );
    expect(ogMeta("zh-Hant", PROD_ORIGIN).ogImageUrl).toBe(
      "https://app.matchwire.ai/og-image-zh-hant.png",
    );
  });
});

describe("OG_FALLBACK (ErrorBoundary rendering without loader data)", () => {
  it("equals the resolved en card exactly, except og:image degrades to a root-relative URL", () => {
    // The client-shared fallback cannot read env or request, so it must not fabricate an absolute origin.
    expect(OG_FALLBACK).toEqual({ ...ogMeta("en", PROD_ORIGIN), ogImageUrl: "/og-image.png" });
  });
});

describe("ogImageOrigin", () => {
  const request = (url: string, headers: Record<string, string> = {}): Request =>
    new Request(url, { headers });

  beforeEach(() => {
    resetOgWarnings();
    vi.unstubAllEnvs();
    // Pin "unset" regardless of the ambient shell env — the resolver treats "" as unset, so an
    // exported MW_PUBLIC_WEB_URL on a dev machine cannot leak into the env-unset cases. Tests
    // that exercise a set value stub their own on top.
    vi.stubEnv("MW_PUBLIC_WEB_URL", "");
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it("uses MW_PUBLIC_WEB_URL's origin when set to an http(s) URL", () => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.example.com");
    const origin = ogImageOrigin(request("http://internal:3000/"));
    expect(origin).toBe("https://app.example.com");
    for (const locale of SUPPORTED_LOCALES) {
      const file = locale === "en" ? "og-image.png" : `og-image-${locale.toLowerCase()}.png`;
      expect(ogImageUrl(locale, origin)).toBe(`https://app.example.com/${file}`);
    }
  });

  it("normalizes a trailing-slash/path env value to its origin only", () => {
    vi.stubEnv("MW_PUBLIC_WEB_URL", "https://app.example.com/sub/");
    expect(ogImageOrigin(request("http://internal:3000/"))).toBe("https://app.example.com");
  });

  it("warns once on an unparseable env value and falls back to the request origin", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("MW_PUBLIC_WEB_URL", "not a url");
    expect(ogImageOrigin(request("https://self.example.org/page"))).toBe(
      "https://self.example.org",
    );
    expect(ogImageOrigin(request("https://self.example.org/page"))).toBe(
      "https://self.example.org",
    );
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("warns once on a non-http(s) env value and falls back to the request origin", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("MW_PUBLIC_WEB_URL", "ftp://app.example.com");
    expect(ogImageOrigin(request("https://self.example.org/"))).toBe("https://self.example.org");
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("derives from validated X-Forwarded-Host + X-Forwarded-Proto when env is unset", () => {
    expect(
      ogImageOrigin(
        request("http://internal:3000/", {
          "x-forwarded-host": "app.example.com, proxy.internal",
          "x-forwarded-proto": "https, http",
        }),
      ),
    ).toBe("https://app.example.com");
  });

  it("falls back to the Host header (request.url scheme) without forwarded headers", () => {
    expect(ogImageOrigin(request("http://internal:3000/", { host: "app.example.com" }))).toBe(
      "http://app.example.com",
    );
  });

  it("falls back to request.url's origin when the host headers are garbage", () => {
    expect(
      ogImageOrigin(
        request("https://self.example.org/page", {
          "x-forwarded-host": "evil.example.com/phish path",
          host: "also bad",
        }),
      ),
    ).toBe("https://self.example.org");
  });

  it("ignores a garbage X-Forwarded-Proto and keeps the request.url scheme", () => {
    expect(
      ogImageOrigin(
        request("https://internal:3000/", {
          host: "app.example.com",
          "x-forwarded-proto": "gopher",
        }),
      ),
    ).toBe("https://app.example.com");
  });
});
