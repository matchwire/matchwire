import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { educationEntrySchema } from "./candidate";
import {
  CANDIDATE_EDUCATION_LEVELS,
  educationLevelOfStudyType,
  normalizeEducation,
  STUDY_TYPE_ALIASES,
  STUDY_TYPE_LOOKUP,
} from "./education-catalog";
import { EDUCATION_LEVELS } from "./job";

describe("CANDIDATE_EDUCATION_LEVELS (the shared ladder, ADR-0176)", () => {
  it('is the job-side EDUCATION_LEVELS ladder without "none", order preserved (suffix)', () => {
    expect(["none", ...CANDIDATE_EDUCATION_LEVELS]).toEqual([...EDUCATION_LEVELS]);
  });

  it("orders the ladder high_school < associate < bachelor < master < doctorate", () => {
    expect(CANDIDATE_EDUCATION_LEVELS).toEqual([
      "high_school",
      "associate",
      "bachelor",
      "master",
      "doctorate",
    ]);
  });
});

describe("educationEntrySchema.level membership", () => {
  it.each([
    ["the job-side disclosure token", "none"],
    ["a display wording", "Bachelor"],
    ["uppercase", "BACHELOR"],
    ["free text", "学士"],
    ["the empty string", ""],
  ])("rejects %s (case %#)", (_kind, level) => {
    expect(
      educationEntrySchema.safeParse({ institution: "University of Tokyo", level }).success,
    ).toBe(false);
  });

  it("keeps studyType a free-form string beside the coded level (two layers)", () => {
    const parsed = educationEntrySchema.parse({
      institution: "University of Tokyo",
      studyType: "飛び級課程",
      level: "bachelor",
    });
    expect(parsed.studyType).toBe("飛び級課程");
    expect(parsed.level).toBe("bachelor");
  });
});

describe("study-type wording normalization (STUDY_TYPE_LOOKUP)", () => {
  it("resolves the issue's mapping across the curated editor wordings", () => {
    expect(educationLevelOfStudyType("学士")).toBe("bachelor");
    expect(educationLevelOfStudyType("修士")).toBe("master");
    expect(educationLevelOfStudyType("博士")).toBe("doctorate");
    expect(educationLevelOfStudyType("高等専門学校")).toBe("associate");
    expect(educationLevelOfStudyType("専門学校")).toBe("associate");
    expect(educationLevelOfStudyType("高等学校")).toBe("high_school");
  });

  it("resolves level codes and the minimal unambiguous aliases", () => {
    expect(educationLevelOfStudyType("bachelor")).toBe("bachelor");
    expect(educationLevelOfStudyType("Bachelor's degree")).toBe("bachelor");
    expect(educationLevelOfStudyType("Master's degree")).toBe("master");
    expect(educationLevelOfStudyType("PhD")).toBe("doctorate");
    expect(educationLevelOfStudyType("Ph.D.")).toBe("doctorate");
    expect(educationLevelOfStudyType("短期大学")).toBe("associate");
    expect(educationLevelOfStudyType("短大")).toBe("associate");
    expect(educationLevelOfStudyType("Junior College")).toBe("associate");
    expect(educationLevelOfStudyType("高校")).toBe("high_school");
  });

  it("folds case, width, and whitespace before matching (normalizeSkillTerm)", () => {
    expect(educationLevelOfStudyType("BACHELOR")).toBe("bachelor");
    expect(educationLevelOfStudyType(" 学士 ")).toBe("bachelor");
    expect(educationLevelOfStudyType("high school")).toBe("high_school");
  });

  it("maps nothing outside the table — the open vocabulary keeps only its raw text", () => {
    expect(educationLevelOfStudyType("MBA")).toBeUndefined();
    expect(educationLevelOfStudyType("飛び級課程")).toBeUndefined();
    expect(educationLevelOfStudyType("")).toBeUndefined();
  });

  it("every alias resolves to its owner and no folded key is claimed twice", () => {
    for (const [level, aliases] of Object.entries(STUDY_TYPE_ALIASES)) {
      for (const alias of aliases) {
        expect(educationLevelOfStudyType(alias), alias).toBe(level);
      }
    }
    const claimed = [...STUDY_TYPE_LOOKUP.keys()];
    expect(new Set(claimed).size).toBe(claimed.length);
  });
});

describe("normalizeEducation (the write-choke derivation)", () => {
  it("a mapped studyType always owns level: derives when absent, overwrites when stale", () => {
    const profile = {
      education: [
        { institution: "University of Tokyo", studyType: "学士" },
        { institution: "Kyoto University", studyType: "修士", level: "bachelor" },
      ],
    };
    expect(normalizeEducation(profile).education).toEqual([
      { institution: "University of Tokyo", studyType: "学士", level: "bachelor" },
      { institution: "Kyoto University", studyType: "修士", level: "master" },
    ]);
  });

  it("an unmappable or absent studyType leaves level untouched (explicit levels survive)", () => {
    const profile = {
      education: [
        { institution: "University X", studyType: "MBA", level: "master" },
        { institution: "University Y", level: "doctorate" },
        { institution: "University Z", studyType: "飛び級課程" },
      ],
    };
    expect(normalizeEducation(profile)).toBe(profile);
  });

  it("never writes studyType or any other field", () => {
    const entry = {
      institution: "University of Tokyo",
      area: "Computer Science",
      studyType: "学士",
      score: "3.9/4.0",
      provenance: "provided",
    };
    const [normalized] = normalizeEducation({ education: [entry] }).education;
    expect(normalized).toEqual({ ...entry, level: "bachelor" });
  });

  it("passes garbage shapes through untouched for the parse to reject (normalizeMobility discipline)", () => {
    const profile = {
      education: [{ studyType: 5 }, "nonsense", null, { studyType: "MBA", level: "phd" }],
    };
    expect(normalizeEducation(profile as { education?: unknown })).toBe(profile);
  });

  it("returns the same reference when nothing changes, and is idempotent (property)", () => {
    const entryArb = fc.record(
      {
        institution: fc.constantFrom("University of Tokyo", "Univ"),
        studyType: fc.constantFrom("学士", "修士", "Bachelor", "MBA", "飛び級課程", "  "),
        level: fc.constantFrom(...CANDIDATE_EDUCATION_LEVELS),
        provenance: fc.constantFrom("provided", "observed"),
      },
      { requiredKeys: ["institution"] },
    );
    fc.assert(
      fc.property(fc.array(entryArb, { maxLength: 5 }), (education) => {
        const once = normalizeEducation({ education });
        const twice = normalizeEducation(once);
        expect(twice).toEqual(once);
        expect(normalizeEducation(once)).toBe(once);
      }),
    );
    const clean = {
      education: [{ institution: "University of Tokyo", studyType: "学士", level: "bachelor" }],
    };
    expect(normalizeEducation(clean)).toBe(clean);
  });
});
