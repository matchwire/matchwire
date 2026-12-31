import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  companyNameCoreForm,
  companyNameInputSchema,
  companyNameKey,
  isCertainCompanyNameMatch,
  isNearCompanyNameMatch,
} from "./company-name";

describe("companyNameKey", () => {
  it("folds width, whitespace, and case into one key", () => {
    const spellings = [
      "株式会社Hoge",
      "株式会社　Hoge",
      " 株式会社 hoge ",
      "株式会社ｈｏｇｅ",
      "株式会社HOGE",
    ];
    for (const spelling of spellings) {
      expect(companyNameKey(spelling)).toBe("株式会社hoge");
    }
  });

  it("retains corporate forms in keys to distinguish different company types", () => {
    expect(companyNameKey("株式会社Hoge")).not.toBe(companyNameKey("有限会社Hoge"));
  });

  it("keeps katakana and hiragana readings distinct", () => {
    expect(companyNameKey("ホゲ")).not.toBe(companyNameKey("ほげ"));
  });

  it("NFKC normalizes squared and full-width corporate abbreviations to the parenthesized form", () => {
    expect(companyNameKey("㈱Hoge")).toBe("(株)hoge");
    expect(companyNameKey("（株）Hoge")).toBe("(株)hoge");
  });

  it("property: whitespace insertion never changes the key", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.integer({ min: 0, max: 20 }),
        fc.constantFrom(" ", "　", "\t", "\n"),
        (raw, at, ws) => {
          const index = Math.min(at, raw.length);
          const spaced = `${raw.slice(0, index)}${ws}${raw.slice(index)}`;
          expect(companyNameKey(spaced)).toBe(companyNameKey(raw));
        },
      ),
    );
  });

  it("property: the key is idempotent", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 40 }), (raw) => {
        const once = companyNameKey(raw);
        expect(companyNameKey(once)).toBe(once);
      }),
    );
  });
});

describe("companyNameCoreForm", () => {
  it("splits a leading corporate form", () => {
    expect(companyNameCoreForm(companyNameKey("株式会社Hoge"))).toEqual({
      core: "hoge",
      form: "株式会社",
    });
  });

  it("splits a trailing corporate form", () => {
    expect(companyNameCoreForm(companyNameKey("Hoge株式会社"))).toEqual({
      core: "hoge",
      form: "株式会社",
    });
  });

  it("maps parenthesized abbreviations to the full form", () => {
    expect(companyNameCoreForm(companyNameKey("(株)Hoge"))).toEqual({
      core: "hoge",
      form: "株式会社",
    });
    expect(companyNameCoreForm(companyNameKey("Hoge㈱"))).toEqual({
      core: "hoge",
      form: "株式会社",
    });
  });

  it("takes exactly one token — leading first", () => {
    expect(companyNameCoreForm("株式会社hoge株式会社")).toEqual({
      core: "hoge株式会社",
      form: "株式会社",
    });
  });

  it("a name that is only a legal form has an empty core", () => {
    expect(companyNameCoreForm(companyNameKey("株式会社"))).toEqual({ core: "", form: "株式会社" });
    expect(companyNameCoreForm(companyNameKey("(有)"))).toEqual({ core: "", form: "有限会社" });
  });

  it("no token → the whole key is the core, form null", () => {
    expect(companyNameCoreForm(companyNameKey("Hoge"))).toEqual({ core: "hoge", form: null });
  });
});

describe("isCertainCompanyNameMatch", () => {
  // Table cases distinguish certain matches under ADR-0203 ruling 3.
  const certain: ReadonlyArray<[string, string]> = [
    ["株式会社Hoge", "Hoge"], // form vs none
    ["Hoge", "Hoge株式会社"], // none vs trailing form
    ["株式会社Hoge", "Hoge株式会社"], // same legal form as prefix or suffix
    ["(株)Hoge", "株式会社Hoge"], // abbreviation vs full form
    ["㈱Hoge", "Hoge株式会社"], // squared abbreviation, trailing full
    ["株式会社　ｈｏｇｅ", "株式会社hoge"], // width + whitespace only
    ["有限会社Hoge", "hoge"], // other form vs none
  ];
  const notCertain: ReadonlyArray<[string, string]> = [
    ["株式会社Hoge", "有限会社Hoge"], // different legal forms
    ["株式会社", "株式会社"], // empty cores match nothing — even themselves
    ["(株)", "株式会社Hoge"], // empty core on one side
    ["ホゲ", "ほげ"], // kana reading difference is not folded
    ["株式会社Hoge", "株式会社Hogehd"], // substring is not containment-matched
    ["Hoge", "Hoga"], // different cores
  ];

  it.each(certain)("certain match (case %#)", (a, b) => {
    expect(isCertainCompanyNameMatch(a, b)).toBe(true);
    expect(isCertainCompanyNameMatch(b, a)).toBe(true);
  });

  it.each(notCertain)("not a certain match (case %#)", (a, b) => {
    expect(isCertainCompanyNameMatch(a, b)).toBe(false);
    expect(isCertainCompanyNameMatch(b, a)).toBe(false);
  });

  it("every certain company match is also a near match", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ maxLength: 20 }),
        (a, b) => {
          if (isCertainCompanyNameMatch(a, b)) expect(isNearCompanyNameMatch(a, b)).toBe(true);
        },
      ),
    );
  });
});

describe("isNearCompanyNameMatch (the suggestion lane's threshold)", () => {
  const near: ReadonlyArray<[string, string]> = [
    ["株式会社Hoge", "有限会社Hoge"], // same core, legal forms disagree
    ["(株)Hoge", "合同会社hoge"], // abbreviation vs another form, width/case folded
    ["Hoge", "株式会社Hogeホールディングス"], // the words inside the official name
    ["株式会社Hogeホールディングス", "Hoge"], // …and the official name inside the words
    ["Hoge", "Hoge"], // identical
    ["東京 海上", "東京海上株式会社"], // whitespace folded, then equal
  ];
  const notNear: ReadonlyArray<[string, string]> = [
    ["H", "株式会社Hoge"], // a one-character core is contained by everything
    ["株式会社Hoge", "H"],
    ["ホゲ", "ほげ"], // kana reading difference is still no match
    ["株式会社", "株式会社Hoge"], // a bare legal form has no core
    ["株式会社", "株式会社"],
    ["Hoge", "Hoga"], // neither contains the other
  ];

  it.each(near)("near match (case %#)", (a, b) => {
    expect(isNearCompanyNameMatch(a, b)).toBe(true);
    expect(isNearCompanyNameMatch(b, a)).toBe(true);
  });

  it.each(notNear)("not a near match (case %#)", (a, b) => {
    expect(isNearCompanyNameMatch(a, b)).toBe(false);
    expect(isNearCompanyNameMatch(b, a)).toBe(false);
  });

  it("the containment floor is two characters of the SHORTER core, counted in code points", () => {
    expect(isNearCompanyNameMatch("Ho", "株式会社Hoge")).toBe(true);
    expect(isNearCompanyNameMatch("h", "株式会社Hoge")).toBe(false);
    expect(isNearCompanyNameMatch("海上", "東京海上株式会社")).toBe(true);
    expect(isNearCompanyNameMatch("海", "東京海上株式会社")).toBe(false);
  });

  it("property: certain match is symmetric", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), fc.string({ maxLength: 30 }), (a, b) => {
        expect(isCertainCompanyNameMatch(a, b)).toBe(isCertainCompanyNameMatch(b, a));
      }),
    );
  });

  it("property: every name with a non-empty core certainly matches itself", () => {
    fc.assert(
      fc.property(fc.string({ minLength: 1, maxLength: 30 }), (raw) => {
        const { core } = companyNameCoreForm(companyNameKey(raw));
        expect(isCertainCompanyNameMatch(raw, raw)).toBe(core !== "");
      }),
    );
  });
});

describe("companyNameInputSchema", () => {
  it("trims and requires non-empty", () => {
    expect(companyNameInputSchema.parse("  株式会社Hoge  ")).toBe("株式会社Hoge");
    expect(companyNameInputSchema.safeParse("   ").success).toBe(false);
    expect(companyNameInputSchema.safeParse("").success).toBe(false);
  });

  it("bounds at the SHORT tier ceiling", () => {
    expect(companyNameInputSchema.safeParse("€".repeat(256)).success).toBe(true);
    expect(companyNameInputSchema.safeParse("a".repeat(257)).success).toBe(false);
  });
});
