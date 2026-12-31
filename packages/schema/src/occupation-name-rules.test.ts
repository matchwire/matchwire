import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  OCCUPATION_NAME_PATTERN_CJK,
  OCCUPATION_NAME_PATTERN_EN,
  tidyOccupationNameCjk,
  tidyOccupationNameEn,
  tidyOccupationNames,
} from "./occupation-name-rules";

/** The English pattern without its Title-Case lookahead — the shape the tidy guarantees. */
const EN_SHAPE = /^[!-~]+(?: [!-~]+)*$/;

describe("tidyOccupationNames (examples)", () => {
  it("deletes the space inside a Japanese name — the one slip the audit measured", () => {
    expect(tidyOccupationNameCjk("HR ビジネスパートナー")).toBe("HRビジネスパートナー");
  });

  it("widens half-width parentheses in a Traditional Chinese name", () => {
    expect(tidyOccupationNameCjk("資訊科技教師(國中/高中)")).toBe("資訊科技教師（國中/高中）");
  });

  it("deletes an ideographic space (U+3000) too", () => {
    expect(tidyOccupationNameCjk("ソフトウェア　エンジニア")).toBe("ソフトウェアエンジニア");
  });

  it("trims and folds English whitespace to single spaces", () => {
    expect(tidyOccupationNameEn("  software  engineer ")).toBe("software engineer");
    expect(tidyOccupationNameEn("cloud\tDevOps　engineer")).toBe("cloud DevOps engineer");
  });

  it("never touches English capitals — acronyms and proper nouns are the model's call", () => {
    expect(tidyOccupationNameEn("SRE")).toBe("SRE");
    expect(tidyOccupationNameEn("Steiner school teacher")).toBe("Steiner school teacher");
  });

  it("routes each of the four names through its language's rule", () => {
    expect(
      tidyOccupationNames({
        en: " HR  business partner",
        ja: "HR ビジネスパートナー",
        zhHans: "人力资源 业务伙伴",
        zhHant: "人資(業務夥伴)",
      }),
    ).toEqual({
      en: "HR business partner",
      ja: "HRビジネスパートナー",
      zhHans: "人力资源业务伙伴",
      zhHant: "人資（業務夥伴）",
    });
  });
});

describe("OCCUPATION_NAME_PATTERN_EN", () => {
  it.each(["IT support technician", "cloud DevOps engineer", "SRE", "software developer"])(
    "accepts a valid name (case %#)",
    (name) => {
      expect(OCCUPATION_NAME_PATTERN_EN.test(name)).toBe(true);
    },
  );

  it.each(["Software Engineer", "software  engineer", " sre", "sre ", "", "ソフトウェア"])(
    "rejects an invalid name (case %#)",
    (name) => {
      expect(OCCUPATION_NAME_PATTERN_EN.test(name)).toBe(false);
    },
  );
});

describe("OCCUPATION_NAME_PATTERN_CJK", () => {
  it.each(["情シス", "資訊科技教師（國中/高中）", "软件工程师", "SRE"])(
    "accepts a valid name (case %#)",
    (name) => {
      expect(OCCUPATION_NAME_PATTERN_CJK.test(name)).toBe(true);
    },
  );

  it.each(["HR ビジネスパートナー", "資訊科技教師(國中/高中)", "ソフトウェア　エンジニア", ""])(
    "rejects an invalid name (case %#)",
    (name) => {
      expect(OCCUPATION_NAME_PATTERN_CJK.test(name)).toBe(false);
    },
  );
});

describe("tidyOccupationNames (properties)", () => {
  it("the CJK tidy's non-empty output always satisfies the CJK pattern", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (name) => {
        const tidied = tidyOccupationNameCjk(name);
        if (tidied !== "") expect(OCCUPATION_NAME_PATTERN_CJK.test(tidied)).toBe(true);
      }),
    );
  });

  it("the English tidy's non-empty output over printable ASCII and whitespace always has the pattern's shape", () => {
    const printableOrSpace = fc.string({
      unit: fc.oneof(
        fc.integer({ min: 0x21, max: 0x7e }).map((code) => String.fromCharCode(code)),
        fc.constantFrom(" ", "\t", "\n", "\u3000", "\u00a0"),
      ),
    });
    fc.assert(
      fc.property(printableOrSpace, (name) => {
        const tidied = tidyOccupationNameEn(name);
        if (tidied !== "") expect(EN_SHAPE.test(tidied)).toBe(true);
      }),
    );
  });

  it("both tidies are idempotent", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme" }), (name) => {
        expect(tidyOccupationNameEn(tidyOccupationNameEn(name))).toBe(tidyOccupationNameEn(name));
        expect(tidyOccupationNameCjk(tidyOccupationNameCjk(name))).toBe(
          tidyOccupationNameCjk(name),
        );
      }),
    );
  });
});
