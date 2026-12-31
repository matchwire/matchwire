import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { normalizeSkillTerm } from "./candidate-facets";
import { ASSESSMENT_GAP_SECTIONS } from "./candidate-job-assessment";
import { COMPLETENESS_SECTION_IDS } from "./completeness";
import { LANGUAGE_CODES } from "./language-catalog";
import {
  askedFactMessageRef,
  detectUnansweredRequirements,
  seatAskedProfileFacts,
  UNANSWERED_FACT_NAME_MAX_LENGTH,
  UNANSWERED_QUESTION_SECTION_IDS,
  UNANSWERED_REQUIREMENT_AXES,
  UNANSWERED_REQUIREMENT_SECTION_IDS,
  UNANSWERED_REQUIREMENT_SECTIONS,
  type UnansweredRequirementFact,
  unansweredFactRef,
  unansweredOf,
  unansweredRequirementFactSchema,
  unansweredRequirementStands,
} from "./unanswered-facts";

describe("unansweredRequirementFactSchema", () => {
  it("parses a requirement record", () => {
    const requirement = {
      kind: "requirement",
      axis: "certification",
      name: null,
      sectionId: "certificates",
    };
    expect(unansweredRequirementFactSchema.parse(requirement)).toEqual(requirement);
    // The retired grab-bag spelling of the certification section is out of the vocabulary.
    expect(
      unansweredRequirementFactSchema.safeParse({ ...requirement, sectionId: "extras" }).success,
    ).toBe(false);
  });

  it("pins the axis↔section correspondence and the name's null rule (proficiency alone carries a name)", () => {
    expect(
      unansweredRequirementFactSchema.safeParse({
        kind: "requirement",
        axis: "skill_proficiency",
        name: "Go",
        sectionId: "skills",
      }).success,
    ).toBe(false);
    for (const [axis, sectionId] of [
      ["language", "languages"],
      ["education", "education"],
      ["certification", "certificates"],
    ] as const) {
      expect(
        unansweredRequirementFactSchema.safeParse({
          kind: "requirement",
          axis,
          name: "Something",
          sectionId,
        }).success,
      ).toBe(false);
      expect(
        unansweredRequirementFactSchema.safeParse({
          kind: "requirement",
          axis,
          name: null,
          sectionId,
        }).success,
      ).toBe(true);
    }
    expect(
      unansweredRequirementFactSchema.safeParse({
        kind: "requirement",
        axis: "skill_proficiency",
        name: null,
        sectionId: "proficiency",
      }).success,
    ).toBe(false);
  });

  it("the retired named-skill axis is out of the vocabulary: a stored record on it fails parse", () => {
    // Assembled so a bulk rename can never rewrite the ban into vacuity.
    expect(
      unansweredRequirementFactSchema.safeParse({
        kind: "requirement",
        axis: "sk" + "ill",
        name: "Go",
        sectionId: "skills",
      }).success,
    ).toBe(false);
    expect(UNANSWERED_REQUIREMENT_AXES).toEqual([
      "language",
      "education",
      "certification",
      "skill_proficiency",
    ]);
    expect(UNANSWERED_REQUIREMENT_SECTION_IDS).not.toContain("skills");
  });

  it("unansweredOf folds absence to none (AC1's reader side)", () => {
    expect(unansweredOf({})).toEqual([]);
    const record: UnansweredRequirementFact = {
      kind: "requirement",
      axis: "language",
      name: null,
      sectionId: "languages",
    };
    expect(unansweredOf({ unanswered: [record] })).toEqual([record]);
  });
});

describe("the section vocabulary", () => {
  it("the axis→section map is total and lands on real completeness sections", () => {
    for (const axis of UNANSWERED_REQUIREMENT_AXES) {
      expect(COMPLETENESS_SECTION_IDS).toContain(UNANSWERED_REQUIREMENT_SECTIONS[axis]);
    }
    expect(new Set(UNANSWERED_REQUIREMENT_SECTION_IDS)).toEqual(
      new Set(Object.values(UNANSWERED_REQUIREMENT_SECTIONS)),
    );
  });

  it("speaks the renamed vocabulary: certificates in, extras out — in both section ranges", () => {
    expect(UNANSWERED_REQUIREMENT_SECTION_IDS).toContain("certificates");
    expect(UNANSWERED_REQUIREMENT_SECTION_IDS).not.toContain("extras");
    expect(UNANSWERED_QUESTION_SECTION_IDS).toContain("certificates");
    expect(UNANSWERED_QUESTION_SECTION_IDS).not.toContain("extras");
  });

  it("a company's question may point at exactly the sections the assess materials carry", () => {
    // The materials-backed sections are ASSESSMENT_GAP_SECTIONS' value range today. A PR widening the
    // material projection must widen UNANSWERED_QUESTION_SECTION_IDS in the same PR — this pin is the gate.
    expect(new Set(UNANSWERED_QUESTION_SECTION_IDS)).toEqual(
      new Set(Object.values(ASSESSMENT_GAP_SECTIONS)),
    );
  });
});

describe("unansweredFactRef (the fact's own identifier)", () => {
  it("a proficiency gap's identifier normalizes the name — width and case variants share one identifier", () => {
    const ref = unansweredFactRef({
      kind: "requirement",
      axis: "skill_proficiency",
      name: "TypeScript",
      sectionId: "proficiency",
    });
    expect(ref).toBe("proficiency:typescript");
    expect(
      unansweredFactRef({
        kind: "requirement",
        axis: "skill_proficiency",
        name: "TｙｐｅScript",
        sectionId: "proficiency",
      }),
    ).toBe(ref);
  });

  it("a per-section axis's identifier IS its section — no posting, no time, no name", () => {
    for (const [axis, sectionId] of [
      ["language", "languages"],
      ["education", "education"],
      ["certification", "certificates"],
    ] as const) {
      expect(unansweredFactRef({ kind: "requirement", axis, name: null, sectionId })).toBe(
        sectionId,
      );
    }
  });

  it("the identifier fits the 128 web cap for any name, and never ends in a lone surrogate (property)", () => {
    fc.assert(
      fc.property(fc.string({ unit: "binary", minLength: 1, maxLength: 256 }), (name) => {
        const ref = unansweredFactRef({
          kind: "requirement",
          axis: "skill_proficiency",
          name,
          sectionId: "proficiency",
        });
        expect(ref.length).toBeLessThanOrEqual(128);
        // A UTF-8 round-trip must reproduce the identifier byte-identically — no dangling surrogate.
        expect(Buffer.from(ref, "utf8").toString("utf8")).toBe(ref);
      }),
    );
    // An astral pair straddling the ceiling is dropped whole, not cut into a lone surrogate.
    const astral = unansweredFactRef({
      kind: "requirement",
      axis: "skill_proficiency",
      name: `${"€".repeat(UNANSWERED_FACT_NAME_MAX_LENGTH - 1)}😀€`,
      sectionId: "proficiency",
    });
    expect(astral.endsWith("€")).toBe(true);
    expect(Buffer.from(astral, "utf8").toString("utf8")).toBe(astral);
    expect(UNANSWERED_FACT_NAME_MAX_LENGTH).toBe(80);
  });
});

describe("unansweredRequirementStands (the read-time settlement)", () => {
  const provided = { provenance: "provided" as const };
  const record = (
    axis: "language" | "education" | "certification",
    sectionId: "languages" | "education" | "certificates",
  ): UnansweredRequirementFact => ({ kind: "requirement", axis, name: null, sectionId });
  const proficiency: UnansweredRequirementFact = {
    kind: "requirement",
    axis: "skill_proficiency",
    name: "TypeScript",
    sectionId: "proficiency",
  };

  it("a per-section fact stands while its section is empty and settles on any entry (AC7)", () => {
    expect(unansweredRequirementStands(record("language", "languages"), {})).toBe(true);
    expect(
      unansweredRequirementStands(record("language", "languages"), {
        languages: [{ language: "ja", ...provided }],
      }),
    ).toBe(false);
    expect(unansweredRequirementStands(record("education", "education"), {})).toBe(true);
    expect(
      unansweredRequirementStands(record("education", "education"), {
        education: [{ institution: "High school equivalency", ...provided }],
      }),
    ).toBe(false);
    expect(unansweredRequirementStands(record("certification", "certificates"), {})).toBe(true);
    expect(
      unansweredRequirementStands(record("certification", "certificates"), {
        certificates: [{ name: "Level 2 bookkeeping", ...provided }],
      }),
    ).toBe(false);
  });

  it("a proficiency fact stands only while the skill is LISTED without a level — writing the level or dropping the skill settles it (AC7)", () => {
    expect(
      unansweredRequirementStands(proficiency, { skills: [{ name: "typescript", ...provided }] }),
    ).toBe(true);
    expect(
      unansweredRequirementStands(proficiency, {
        skills: [{ name: "TypeScript", proficiency: { scale: "mw7", level: 2 }, ...provided }],
      }),
    ).toBe(false);
    expect(
      unansweredRequirementStands(proficiency, { skills: [{ name: "Go", ...provided }] }),
    ).toBe(false);
    expect(unansweredRequirementStands(proficiency, {})).toBe(false);
  });

  it("agrees with the detector on every requirement it records (property)", () => {
    const skillName = fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0);
    fc.assert(
      fc.property(
        fc.array(skillName, { minLength: 1, maxLength: 4 }),
        fc.array(skillName, { maxLength: 4 }),
        fc.boolean(),
        fc.boolean(),
        (required, listed, hasLanguage, hasCertificate) => {
          const posting = {
            languageRequirements: [{ language: "en" as const, level: "business" as const }],
            certificationRequirements: [{ name: "IT Fundamentals" }],
            skillRequirements: required.map((name) => ({
              name,
              necessity: "required" as const,
              minProficiency: { scale: "mw7" as const, level: 3 },
            })),
          };
          const profile = {
            skills: listed.map((name) => ({ name, ...provided })),
            ...(hasLanguage ? { languages: [{ language: "ja" as const, ...provided }] } : {}),
            ...(hasCertificate
              ? { certificates: [{ name: "Level 2 bookkeeping", ...provided }] }
              : {}),
          };
          for (const fact of detectUnansweredRequirements(posting, profile)) {
            expect(unansweredRequirementStands(fact, profile)).toBe(true);
          }
        },
      ),
    );
  });
});

describe("detectUnansweredRequirements (AC4)", () => {
  const provided = { provenance: "provided" as const };
  const emptyProfile = {};

  it("language: ONE nameless record while the section is empty, however many codes the posting asks for", () => {
    const posting = {
      languageRequirements: [
        { language: "ja" as const, level: "business" as const },
        { language: "en" as const, level: "conversational" as const },
      ],
    };
    expect(detectUnansweredRequirements(posting, emptyProfile)).toEqual([
      { kind: "requirement", axis: "language", name: null, sectionId: "languages" },
    ]);
    const answered = {
      languages: [
        { language: "ja" as const, ...provided },
        { language: "en" as const, ...provided },
      ],
    };
    expect(detectUnansweredRequirements(posting, answered)).toEqual([]);
  });

  it("language: any listed entry answers — a different language or a lower level is never recorded", () => {
    const posting = {
      languageRequirements: [{ language: "en" as const, level: "business" as const }],
    };
    for (const languages of [
      [{ language: "ja" as const, ...provided }],
      [{ language: "en" as const, fluency: "basic" as const, ...provided }],
    ]) {
      expect(detectUnansweredRequirements(posting, { languages })).toEqual([]);
    }
  });

  it('language: level "none" alone records nothing, and one real level beside it records the section', () => {
    expect(
      detectUnansweredRequirements(
        { languageRequirements: [{ language: "ja" as const, level: "none" as const }] },
        emptyProfile,
      ),
    ).toEqual([]);
    expect(
      detectUnansweredRequirements(
        {
          languageRequirements: [
            { language: "ja" as const, level: "none" as const },
            { language: "sw" as const, level: "business" as const },
          ],
        },
        emptyProfile,
      ),
    ).toEqual([{ kind: "requirement", axis: "language", name: null, sectionId: "languages" }]);
  });

  it("language: every vocabulary code answers the section (property over the closed set)", () => {
    for (const code of LANGUAGE_CODES) {
      expect(
        detectUnansweredRequirements(
          { languageRequirements: [{ language: "en" as const, level: "business" as const }] },
          { languages: [{ language: code, ...provided }] },
        ),
      ).toEqual([]);
    }
  });

  it("education: a min level records only while the section is empty; any entry answers", () => {
    const posting = { educationRequirement: { minLevel: "bachelor" as const } };
    expect(detectUnansweredRequirements(posting, emptyProfile)).toEqual([
      { kind: "requirement", axis: "education", name: null, sectionId: "education" },
    ]);
    expect(
      detectUnansweredRequirements(posting, {
        education: [{ institution: "High school equivalency", ...provided }],
      }),
    ).toEqual([]);
    expect(
      detectUnansweredRequirements(
        { educationRequirement: { minLevel: "none" as const } },
        emptyProfile,
      ),
    ).toEqual([]);
  });

  it("certification: ONE nameless record while the section is empty, however many names the posting asks for; any entry answers", () => {
    const posting = {
      certificationRequirements: [{ name: "ＡＷＳ　Certification" }, { name: "IT Fundamentals" }],
    };
    expect(detectUnansweredRequirements(posting, emptyProfile)).toEqual([
      { kind: "requirement", axis: "certification", name: null, sectionId: "certificates" },
    ]);
    // An unrelated certificate answers the section — the posting's names are never matched.
    expect(
      detectUnansweredRequirements(posting, {
        certificates: [{ name: "Level 2 bookkeeping", ...provided }],
      }),
    ).toEqual([]);
  });

  it("skill: a listed skill without a proficiency under a floor records `skill_proficiency` in the posting's spelling; a NAMED skill the person never listed records NOTHING; preferred never records", () => {
    const posting = {
      skillRequirements: [
        { name: "Go", necessity: "required" as const },
        {
          name: "TypeScript",
          necessity: "required" as const,
          minProficiency: { scale: "mw7" as const, level: 4 },
        },
        {
          name: "Rust",
          necessity: "preferred" as const,
          minProficiency: { scale: "mw7" as const, level: 5 },
        },
      ],
    };
    expect(
      detectUnansweredRequirements(posting, {
        skills: [{ name: "typescript", ...provided }],
      }),
    ).toEqual([
      {
        kind: "requirement",
        axis: "skill_proficiency",
        name: "TypeScript",
        sectionId: "proficiency",
      },
    ]);
    // A skill the person does not have is not a fact they can add: Go's absence is silence, even
    // with an empty skills section.
    expect(
      detectUnansweredRequirements(
        { skillRequirements: [{ name: "Go", necessity: "required" as const }] },
        emptyProfile,
      ),
    ).toEqual([]);
    expect(
      detectUnansweredRequirements(
        {
          skillRequirements: [
            {
              name: "Go",
              necessity: "required" as const,
              minProficiency: { scale: "mw7" as const, level: 4 },
            },
          ],
        },
        emptyProfile,
      ),
    ).toEqual([]);
    // A proficiency on any matching entry answers the floor, below it or not (AC4).
    expect(
      detectUnansweredRequirements(posting, {
        skills: [
          { name: "Go", ...provided },
          { name: "TypeScript", proficiency: { scale: "mw7", level: 2 }, ...provided },
        ],
      }),
    ).toEqual([]);
  });

  it("a floor-less required skill with an entry records nothing — level shortfalls are not absences", () => {
    expect(
      detectUnansweredRequirements(
        { skillRequirements: [{ name: "Go", necessity: "required" as const }] },
        { skills: [{ name: "go", ...provided }] },
      ),
    ).toEqual([]);
  });

  it("records are proficiency gaps on LISTED skills only: never a skill the person lacks, and silence once every listed floor skill carries a level (property)", () => {
    const skillName = fc.string({ minLength: 1, maxLength: 40 }).filter((s) => s.trim().length > 0);
    const floor = { scale: "mw7" as const, level: 3 };
    fc.assert(
      fc.property(
        fc.array(skillName, { minLength: 1, maxLength: 5 }),
        fc.array(skillName, { maxLength: 5 }),
        (required, listed) => {
          const posting = {
            skillRequirements: required.map((name) => ({
              name,
              necessity: "required" as const,
              minProficiency: floor,
            })),
          };
          const profile = { skills: listed.map((name) => ({ name, ...provided })) };
          const facts = detectUnansweredRequirements(posting, profile);
          const listedNormalized = new Set(listed.map(normalizeSkillTerm));
          for (const fact of facts) {
            expect(fact.axis).toBe("skill_proficiency");
            // Every record names a skill the person LISTED (without a level), never one they lack.
            expect(listedNormalized.has(normalizeSkillTerm(fact.name ?? ""))).toBe(true);
            expect(
              required.some(
                (name) => normalizeSkillTerm(name) === normalizeSkillTerm(fact.name ?? ""),
              ),
            ).toBe(true);
          }
          const everyAnswered = detectUnansweredRequirements(posting, {
            skills: required.map((name) => ({ name, proficiency: floor, ...provided })),
          });
          expect(everyAnswered).toEqual([]);
          // An empty skills section against named requirements is silence too (AC1).
          expect(detectUnansweredRequirements(posting, emptyProfile)).toEqual([]);
        },
      ),
    );
  });

  it("deduplicates by anchor: two floors on names normalizing equal seat one record", () => {
    expect(
      detectUnansweredRequirements(
        {
          skillRequirements: [
            {
              name: "Ｇｏ",
              necessity: "required" as const,
              minProficiency: { scale: "mw7" as const, level: 3 },
            },
            {
              name: "go",
              necessity: "required" as const,
              minProficiency: { scale: "mw7" as const, level: 4 },
            },
          ],
        },
        { skills: [{ name: "Go", ...provided }] },
      ),
    ).toEqual([
      { kind: "requirement", axis: "skill_proficiency", name: "Ｇｏ", sectionId: "proficiency" },
    ]);
  });

  it("every detector output parses as a record (schema round-trip), in axis order", () => {
    const facts = detectUnansweredRequirements(
      {
        languageRequirements: [{ language: "ja", level: "business" as const }],
        educationRequirement: { minLevel: "bachelor" as const },
        certificationRequirements: [{ name: "IT Fundamentals" }],
        skillRequirements: [
          {
            name: "Go",
            necessity: "required" as const,
            minProficiency: { scale: "mw7" as const, level: 3 },
          },
        ],
      },
      { skills: [{ name: "Go", ...provided }] },
    );
    expect(facts.map((fact) => fact.axis)).toEqual([
      "language",
      "education",
      "certification",
      "skill_proficiency",
    ]);
    for (const fact of facts) {
      expect(unansweredRequirementFactSchema.parse(fact)).toEqual(fact);
    }
  });
});

describe("askedFactMessageRef", () => {
  it("names positions msg-a, msg-b, … — digit-free, one per position", () => {
    expect([0, 1, 9, 25].map(askedFactMessageRef)).toEqual(["msg-a", "msg-b", "msg-j", "msg-z"]);
    const refs = Array.from({ length: 26 }, (_, index) => askedFactMessageRef(index));
    expect(new Set(refs).size).toBe(26);
    for (const ref of refs) expect(ref).not.toMatch(/[0-9]/);
  });

  it("refuses a position outside the alphabet", () => {
    for (const index of [-1, 26, 1.5, Number.NaN]) {
      expect(() => askedFactMessageRef(index)).toThrow(
        new RangeError("an asked-fact message ref exists for positions 0 to 25 only"),
      );
    }
  });
});

describe("seatAskedProfileFacts", () => {
  const FIRST_ID = "0b54f38a-1f27-4b13-9c04-3e6a1d1f2a01";
  const SECOND_ID = "0b54f38a-1f27-4b13-9c04-3e6a1d1f2a02";
  const supplied = {
    messages: [
      { ref: "msg-a", messageId: FIRST_ID },
      { ref: "msg-b", messageId: SECOND_ID },
    ],
    sections: ["desiredSalary", "languages"] as const,
  };

  it("seats a supplied ref with a supplied section, carrying the message id the ref named", () => {
    expect(
      seatAskedProfileFacts([{ messageRef: "msg-b", sectionId: "desiredSalary" }], supplied),
    ).toEqual({ seated: [{ messageId: SECOND_ID, sectionId: "desiredSalary" }], dropped: 0 });
  });

  it("drops an unsupplied ref, a section that was not supplied, and a section outside the vocabulary", () => {
    expect(
      seatAskedProfileFacts(
        [
          { messageRef: "msg-c", sectionId: "desiredSalary" },
          { messageRef: FIRST_ID, sectionId: "desiredSalary" },
          // In the vocabulary, but the profile fills it — it was not supplied.
          { messageRef: "msg-a", sectionId: "skills" },
          { messageRef: "msg-a", sectionId: "projects" },
          { messageRef: "msg-a", sectionId: "" },
        ],
        supplied,
      ),
    ).toEqual({ seated: [], dropped: 5 });
  });

  it("collapses exact duplicates, trims the ref, and orders by supply order then section order", () => {
    expect(
      seatAskedProfileFacts(
        [
          { messageRef: "msg-b", sectionId: "languages" },
          // Only the padded spelling names this pair: without the trim it would be dropped.
          { messageRef: " msg-a\n", sectionId: "languages" },
          { messageRef: "msg-a", sectionId: "desiredSalary" },
          { messageRef: "msg-a", sectionId: "desiredSalary" },
        ],
        supplied,
      ).seated,
    ).toEqual([
      { messageId: FIRST_ID, sectionId: "desiredSalary" },
      { messageId: FIRST_ID, sectionId: "languages" },
      { messageId: SECOND_ID, sectionId: "languages" },
    ]);
  });

  it("seats nothing when no section was supplied", () => {
    expect(
      seatAskedProfileFacts([{ messageRef: "msg-a", sectionId: "desiredSalary" }], {
        ...supplied,
        sections: [],
      }),
    ).toEqual({ seated: [], dropped: 1 });
  });
});
