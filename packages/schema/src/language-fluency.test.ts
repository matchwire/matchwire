import { describe, expect, it } from "vitest";
import { LANGUAGE_FLUENCY_LEVELS } from "./language-catalog";
import {
  LANGUAGE_FLUENCY_LABELS,
  languageFluencyLabel,
  languageFluencyLabels,
} from "./language-fluency";
import { DEFAULT_LOCALE, SUPPORTED_LOCALES } from "./person-settings";

describe("the five-rung language ladder's names", () => {
  it("names every rung in every supported locale, and no rung twice", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const labels = LANGUAGE_FLUENCY_LABELS[locale];
      expect(Object.keys(labels).sort()).toEqual([...LANGUAGE_FLUENCY_LEVELS].sort());
      const names = LANGUAGE_FLUENCY_LEVELS.map((tier) => labels[tier]);
      for (const name of names) expect(name.trim()).not.toBe("");
      expect(new Set(names).size).toBe(names.length);
    }
  });

  it("carries the ja names the editor has always shown", () => {
    expect(LANGUAGE_FLUENCY_LABELS.ja).toEqual({
      native: "母語",
      fluent: "流暢",
      business: "ビジネス会話",
      daily: "日常会話",
      basic: "基礎会話",
    });
  });

  it("carries the en names the editor and the JSON Resume export have always shown", () => {
    expect(LANGUAGE_FLUENCY_LABELS.en).toEqual({
      native: "Native",
      fluent: "Fluent",
      business: "Business",
      daily: "Daily conversation",
      basic: "Basic conversation",
    });
  });

  it("reads a supported locale's table and falls back to the default locale for any other", () => {
    expect(languageFluencyLabels("ja")).toBe(LANGUAGE_FLUENCY_LABELS.ja);
    expect(languageFluencyLabels("zh-Hant")).toBe(LANGUAGE_FLUENCY_LABELS["zh-Hant"]);
    expect(languageFluencyLabels("fr")).toBe(LANGUAGE_FLUENCY_LABELS[DEFAULT_LOCALE]);
    expect(languageFluencyLabels("")).toBe(LANGUAGE_FLUENCY_LABELS[DEFAULT_LOCALE]);
  });

  it("names one rung in one locale", () => {
    expect(languageFluencyLabel("business", "ja")).toBe("ビジネス会話");
    expect(languageFluencyLabel("business", "en")).toBe("Business");
    expect(languageFluencyLabel("daily", "fr")).toBe(LANGUAGE_FLUENCY_LABELS[DEFAULT_LOCALE].daily);
  });
});
