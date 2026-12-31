import { describe, expect, it } from "vitest";
import {
  DEFAULT_LOCALE,
  matchAcceptLanguage,
  SUPPORTED_LOCALES,
  supportedLocaleSchema,
  timeZoneSchema,
} from "./person-settings";

describe("supportedLocaleSchema", () => {
  it("accepts exactly the four product locales with en as the default", () => {
    expect(SUPPORTED_LOCALES).toEqual(["en", "ja", "zh-Hans", "zh-Hant"]);
    expect(DEFAULT_LOCALE).toBe("en");
    for (const locale of SUPPORTED_LOCALES) {
      expect(supportedLocaleSchema.parse(locale)).toBe(locale);
    }
    for (const alias of ["fr", "es", "zh", "zh-CN", "zh-TW", "de"]) {
      expect(supportedLocaleSchema.safeParse(alias).success).toBe(false);
    }
  });
});

describe("matchAcceptLanguage", () => {
  it.each([
    ["en-US", "en"],
    ["ja-JP", "ja"],
    ["EN-us", "en"],
    ["JA-jp", "ja"],
    ["zh", "zh-Hans"],
    ["zh-CN", "zh-Hans"],
    ["zh-SG", "zh-Hans"],
    ["zh-Hans", "zh-Hans"],
    ["zh-Hans-TW", "zh-Hans"],
    ["zh-TW", "zh-Hant"],
    ["zh-HK", "zh-Hant"],
    ["zh-MO", "zh-Hant"],
    ["zh-Hant", "zh-Hant"],
    ["zh-Hant-CN", "zh-Hant"],
    ["fr;q=0.8, ja;q=0.9", "ja"],
    ["fr, zh-TW;q=0.8", "zh-Hant"],
    ["zh-CN;q=0.2, zh-TW;q=0.8", "zh-Hant"],
    ["*, es;q=0.3, en;q=0.2", "en"],
  ] as const)("%s -> %s", (header, expected) => {
    expect(matchAcceptLanguage(header)).toBe(expected);
  });

  it.each([null, "", "  ", "*", "ko-KR", "fr-FR", "es-MX", "en_US", "ja;q=0"])(
    "%s has no supported signal",
    (header) => {
      expect(matchAcceptLanguage(header)).toBeNull();
    },
  );
});

describe("timeZoneSchema", () => {
  it("accepts IANA time-zone names", () => {
    expect(timeZoneSchema.parse("Asia/Tokyo")).toBe("Asia/Tokyo");
    expect(timeZoneSchema.parse("America/Los_Angeles")).toBe("America/Los_Angeles");
    expect(timeZoneSchema.parse("UTC")).toBe("UTC");
  });

  it("rejects non-IANA strings", () => {
    expect(timeZoneSchema.safeParse("JST").success).toBe(false);
    expect(timeZoneSchema.safeParse("Tokyo").success).toBe(false);
    expect(timeZoneSchema.safeParse("GMT+9").success).toBe(false);
    expect(timeZoneSchema.safeParse("").success).toBe(false);
  });

  it("rejects null unless the caller opts in with .nullable()", () => {
    expect(timeZoneSchema.safeParse(null).success).toBe(false);
    expect(timeZoneSchema.nullable().parse(null)).toBeNull();
  });
});
