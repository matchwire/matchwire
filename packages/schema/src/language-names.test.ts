import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isLanguageCode, LANGUAGE_CODES, LANGUAGE_NAME_EN } from "./language-catalog";
import { LANGUAGE_NAMES, languageName, languageNames } from "./language-names";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./person-settings";

describe("the language vocabulary's display names", () => {
  it("names every code in every supported locale, with no blank and no extra key", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const names = LANGUAGE_NAMES[locale];
      expect(Object.keys(names).sort()).toEqual([...LANGUAGE_CODES].sort());
      for (const code of LANGUAGE_CODES)
        expect(names[code].trim(), `${locale} ${code}`).not.toBe("");
    }
  });

  it("keeps the en column as LANGUAGE_NAME_EN itself — one English table, no second home to drift", () => {
    expect(LANGUAGE_NAMES.en).toBe(LANGUAGE_NAME_EN);
  });

  it("carries the ADR-0174 framing overrides the editor has always shown", () => {
    expect(LANGUAGE_NAMES.ja.nan).toBe("台湾語(閩南語)");
    expect(LANGUAGE_NAMES["zh-Hant"].nan).toBe("台語（閩南語）");
  });
});

describe("languageName", () => {
  it("reads the locale's word for a known code", () => {
    expect(languageName("en", "ja")).toBe("英語");
    expect(languageName("en", "en")).toBe("English");
    expect(languageName("en", "zh-Hans")).toBe("英语");
    expect(languageName("en", "zh-Hant")).toBe("英文");
    expect(languageName("ja", "ja")).toBe("日本語");
  });

  it("falls back to the default locale's column for an unknown locale, like the fluency labels", () => {
    expect(languageName("en", "fr")).toBe(LANGUAGE_NAMES[DEFAULT_LOCALE].en);
    expect(languageNames("fr")).toBe(LANGUAGE_NAMES[DEFAULT_LOCALE]);
    expect(languageNames("ja")).toBe(LANGUAGE_NAMES.ja);
  });

  it("echoes every string outside the vocabulary, inherited property names included, like englishLanguageName", () => {
    const outsideArb = fc
      .oneof(fc.string(), fc.constantFrom(...Object.getOwnPropertyNames(Object.prototype)))
      .filter((code) => !isLanguageCode(code));
    fc.assert(
      fc.property(outsideArb, fc.constantFrom("ja", "fr"), (code, locale) => {
        expect(languageName(code, locale)).toBe(code);
      }),
    );
  });
});
