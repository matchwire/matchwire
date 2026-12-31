import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { languageCodeSchema, languageSkillSchema } from "./candidate";
import { languageRequirementSchema } from "./job";
import {
  COMMON_LANGUAGE_CODES,
  englishLanguageName,
  FLUENCY_OF_CEFR,
  FLUENCY_OF_JLPT,
  isLanguageCode,
  LANGUAGE_CODES,
  LANGUAGE_FLUENCY_LEVELS,
  LANGUAGE_NAME_ALIASES,
  LANGUAGE_NAME_EN,
  normalizeLanguageEntry,
  normalizeLanguageName,
  normalizeLanguages,
  projectedLanguageTier,
  resolveLanguageTier,
} from "./language-catalog";

describe("LANGUAGE_CODES (the closed vocabulary, ADR-0174)", () => {
  it("is a sorted, unique set of lowercase 2-letter ISO 639-1 codes plus the yue/nan allowlist", () => {
    expect(new Set(LANGUAGE_CODES).size).toBe(LANGUAGE_CODES.length);
    expect([...LANGUAGE_CODES].sort()).toEqual([...LANGUAGE_CODES]);
    for (const code of LANGUAGE_CODES) {
      expect(code).toMatch(/^[a-z]{2,3}$/);
      if (code.length === 3) expect(["yue", "nan"]).toContain(code);
    }
    expect(LANGUAGE_CODES).toContain("yue");
    expect(LANGUAGE_CODES).toContain("nan");
    // The withdrawn ISO 639-1 code stays out.
    expect(LANGUAGE_CODES).not.toContain("sh");
  });

  it("carries an English display name for every code (the export projection is total)", () => {
    for (const code of LANGUAGE_CODES) {
      expect(LANGUAGE_NAME_EN[code], code).toMatch(/\S/);
    }
  });

  it("pins the common browse codes as vocabulary members", () => {
    expect(COMMON_LANGUAGE_CODES).toEqual(["en", "ja", "zh", "ko"]);
    for (const code of COMMON_LANGUAGE_CODES) expect(isLanguageCode(code)).toBe(true);
  });
});

describe("languageCodeSchema membership (candidate and job sides together)", () => {
  it.each(["ja", "en", "zh", "ko", "yue", "nan"])("accepts %s", (code) => {
    expect(languageCodeSchema.safeParse(code).success).toBe(true);
    expect(languageRequirementSchema.safeParse({ language: code, level: "business" }).success).toBe(
      true,
    );
    expect(languageSkillSchema.safeParse({ language: code, fluency: "business" }).success).toBe(
      true,
    );
  });

  it.each([
    ["three-letter ISO 639-3 outside the allowlist", "jpn"],
    ["three-letter ISO 639-3 outside the allowlist", "zho"],
    ["region-qualified tag", "zh-TW"],
    ["English language name", "English"],
    ["Japanese language name", "英語"],
    ["unassigned two-letter code", "xx"],
    ["uppercase", "JA"],
  ])("rejects %s (case %#)", (_kind, value) => {
    expect(languageCodeSchema.safeParse(value).success).toBe(false);
    expect(
      languageRequirementSchema.safeParse({ language: value, level: "business" }).success,
    ).toBe(false);
    expect(languageSkillSchema.safeParse({ language: value }).success).toBe(false);
  });
});

describe("the common 5-tier ladder and its projections", () => {
  it("orders the ladder basic < daily < business < fluent < native", () => {
    expect(LANGUAGE_FLUENCY_LEVELS).toEqual(["basic", "daily", "business", "fluent", "native"]);
  });

  it("pins the deprecated-scale projection tables", () => {
    expect(FLUENCY_OF_CEFR).toEqual({
      C2: "fluent",
      C1: "fluent",
      B2: "business",
      B1: "daily",
      A2: "basic",
      A1: "basic",
    });
    expect(FLUENCY_OF_JLPT).toEqual({
      N1: "fluent",
      N2: "business",
      N3: "daily",
      N4: "basic",
      N5: "basic",
    });
  });

  it("resolveLanguageTier: fluency is the one level; absent stays undefined", () => {
    expect(resolveLanguageTier({ fluency: "daily" })).toBe("daily");
    expect(resolveLanguageTier({})).toBeUndefined();
  });

  it("projectedLanguageTier: the highest cefr/jlpt projection for the folds, else undefined", () => {
    expect(projectedLanguageTier({ cefr: "B2" })).toBe("business");
    expect(projectedLanguageTier({ jlpt: "N3" })).toBe("daily");
    expect(projectedLanguageTier({ cefr: "A1", jlpt: "N1" })).toBe("fluent");
    expect(projectedLanguageTier({ cefr: "C1", jlpt: "N5" })).toBe("fluent");
    expect(projectedLanguageTier({})).toBeUndefined();
  });
});

describe("name normalization (LANGUAGE_NAME_LOOKUP)", () => {
  it("resolves codes, English names, and curated aliases", () => {
    expect(normalizeLanguageName("en")).toBe("en");
    expect(normalizeLanguageName("English")).toBe("en");
    expect(normalizeLanguageName("英語")).toBe("en");
    expect(normalizeLanguageName("えいご")).toBe("en");
    expect(normalizeLanguageName("ENGLISH")).toBe("en");
    expect(normalizeLanguageName("日本語")).toBe("ja");
    expect(normalizeLanguageName("Esperanto")).toBe("eo");
    expect(normalizeLanguageName("Klingon")).toBeUndefined();
  });

  it("lands the script/region words on zh (ADR-0174: no query strands the user)", () => {
    for (const query of [
      "マンダリン",
      "mandarin",
      "普通話",
      "普通话",
      "華語",
      "北京語",
      "繁体字",
      "簡体字",
      "台湾",
      "台灣",
      "taiwan",
    ]) {
      expect(normalizeLanguageName(query), query).toBe("zh");
    }
  });

  it("keeps nan and yue separate and shares Taiwan with nan only for search", () => {
    expect(normalizeLanguageName("台湾語")).toBe("nan");
    expect(normalizeLanguageName("台語")).toBe("nan");
    expect(normalizeLanguageName("閩南語")).toBe("nan");
    expect(normalizeLanguageName("hokkien")).toBe("nan");
    expect(normalizeLanguageName("広東語")).toBe("yue");
    expect(normalizeLanguageName("cantonese")).toBe("yue");
    // 台湾 normalizes to zh (first owner), but stays in nan's SEARCH aliases
    // so the combobox surfaces both.
    expect(LANGUAGE_NAME_ALIASES.nan).toContain("台湾");
  });
});

describe("normalizeLanguages (the write-choke self-heal)", () => {
  it("heals aliased names to codes and folds deprecated cefr/jlpt into fluency", () => {
    const profile = {
      languages: [
        { language: "Japanese", cefr: "C1", provenance: "provided" },
        { language: "英語", jlpt: "N3" },
        { language: "en", fluency: "business", cefr: "A1" },
      ],
    };
    expect(normalizeLanguages(profile).languages).toEqual([
      { language: "ja", fluency: "fluent", provenance: "provided" },
      { language: "en", fluency: "daily" },
      { language: "en", fluency: "business" },
    ]);
  });

  it("leaves an unmappable name in place so the strict parse rejects the write loudly", () => {
    const profile = { languages: [{ language: "Klingon", fluency: "native" }] };
    expect(normalizeLanguages(profile)).toBe(profile);
    expect(languageSkillSchema.safeParse(profile.languages[0]).success).toBe(false);
  });

  it("passes garbage shapes through untouched for the parse to reject (normalizeMobility discipline)", () => {
    const profile = {
      languages: [{ language: 5 }, "nonsense", { language: "ja", cefr: "B3" }],
    };
    const result = normalizeLanguages(profile as { languages?: unknown });
    expect(result).toBe(profile);
  });

  it("returns the same reference when nothing changes, and is idempotent (property)", () => {
    const entryArb = fc.record(
      {
        language: fc.oneof(
          fc.constantFrom(...LANGUAGE_CODES),
          fc.constantFrom("Japanese", "英語", "Klingon", "  "),
        ),
        fluency: fc.constantFrom(...LANGUAGE_FLUENCY_LEVELS),
        cefr: fc.constantFrom("A1", "B1", "C2"),
        jlpt: fc.constantFrom("N5", "N2", "N1"),
        provenance: fc.constantFrom("provided", "observed"),
      },
      { requiredKeys: ["language"] },
    );
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 5 }), (languages) => {
        const once = normalizeLanguages({ languages });
        const twice = normalizeLanguages(once);
        expect(twice).toEqual(once);
      }),
    );
    const clean = { languages: [{ language: "ja", fluency: "native" }] };
    expect(normalizeLanguages(clean)).toBe(clean);
  });

  it("normalizeLanguageEntry returns null exactly for an unmappable string name", () => {
    expect(normalizeLanguageEntry({ language: "Klingon" })).toBeNull();
    expect(normalizeLanguageEntry({ language: "ja" })).toEqual({ language: "ja" });
    expect(normalizeLanguageEntry({ language: 42 })).toEqual({ language: 42 });
  });
});

describe("englishLanguageName (total over any string)", () => {
  it("names a vocabulary code and echoes every other string, inherited property names included", () => {
    const outsideArb = fc
      .oneof(fc.string(), fc.constantFrom(...Object.getOwnPropertyNames(Object.prototype)))
      .filter((code) => !isLanguageCode(code));
    fc.assert(
      fc.property(outsideArb, (code) => {
        expect(englishLanguageName(code)).toBe(code);
      }),
    );
    fc.assert(
      fc.property(fc.constantFrom(...LANGUAGE_CODES), (code) => {
        expect(englishLanguageName(code)).toBe(LANGUAGE_NAME_EN[code]);
      }),
    );
  });
});
