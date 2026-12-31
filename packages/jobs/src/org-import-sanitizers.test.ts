import { COMPANY_IMPORT_SECTION_HEADINGS, JOB_IMPORT_SECTION_HEADINGS } from "@matchwire/prompts";
import {
  COMPANY_IMPORT_FACTS_MAX_ITEMS,
  COMPANY_IMPORT_LINKS_MAX_ITEMS,
  companyImportFragmentSchema,
  JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH,
  JOB_IMPORT_OPEN_QUESTIONS_MAX_ITEMS,
  JOB_IMPORT_SKILLS_MAX_ITEMS,
  jobImportFragmentSchema,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  demoteNonCanonicalHeadings,
  dropOrgOverLimitFields,
  orgImportLengthViolations,
  sanitizeOrgImportRecord,
} from "./org-import-sanitizers";

describe("demoteNonCanonicalHeadings", () => {
  const canonical = JOB_IMPORT_SECTION_HEADINGS;

  it("keeps the canonical headings and body text untouched", () => {
    const markdown = [
      "### 事業とプロダクト",
      "We build instrumentation SaaS.",
      "### 待遇と制度",
      "Remote work available.",
    ].join("\n");
    expect(demoteNonCanonicalHeadings(markdown, canonical)).toBe(markdown);
  });

  it("demotes a Japanese level-3 heading outside the canonical set, keeping its content", () => {
    const markdown = "### 求める人物像\n主体的な人。";
    expect(demoteNonCanonicalHeadings(markdown, canonical)).toBe("求める人物像\n主体的な人。");
  });

  it("demotes headings of every level but 3, canonical text included", () => {
    const markdown = ["# 事業とプロダクト", "#### チームについて", "## Overview"].join("\n");
    expect(demoteNonCanonicalHeadings(markdown, canonical)).toBe(
      ["事業とプロダクト", "チームについて", "Overview"].join("\n"),
    );
  });

  it("demotes the second occurrence of a canonical heading, keeping the first", () => {
    const markdown = [
      "### チームについて",
      "Five people.",
      "### チームについて",
      "Actually seven.",
    ].join("\n");
    expect(demoteNonCanonicalHeadings(markdown, canonical)).toBe(
      ["### チームについて", "Five people.", "チームについて", "Actually seven."].join("\n"),
    );
  });

  it("passes a non-Japanese level-3 heading through as a presumed translation", () => {
    const markdown = "### Business & Product\nWe build SaaS.";
    expect(demoteNonCanonicalHeadings(markdown, canonical)).toBe(markdown);
  });

  it("leaves non-heading lines alone (a mid-line # is not a heading)", () => {
    const markdown = "We write C# and F#.\n#hashtag";
    expect(demoteNonCanonicalHeadings(markdown, canonical)).toBe(markdown);
  });

  it("judges the company face against its own three-heading vocabulary", () => {
    const markdown = ["### どんな会社か", "A SaaS company.", "### 社長挨拶", "Hello."].join("\n");
    expect(demoteNonCanonicalHeadings(markdown, COMPANY_IMPORT_SECTION_HEADINGS)).toBe(
      ["### どんな会社か", "A SaaS company.", "社長挨拶", "Hello."].join("\n"),
    );
  });
});

describe("sanitizeOrgImportRecord — R1 (job face)", () => {
  it("demotes stray description headings and keeps the rest of the record", () => {
    const { record, drops } = sanitizeOrgImportRecord("job", {
      description: "### 事業とプロダクト\nGood business.\n### 独自セクション\nFree text.",
      skillsRequired: ["Go"],
    });
    expect(record).toEqual({
      description: "### 事業とプロダクト\nGood business.\n独自セクション\nFree text.",
      skillsRequired: ["Go"],
    });
    expect(drops).toEqual([]);
  });

  it("drops a description whose demotion leaves only whitespace", () => {
    const { record } = sanitizeOrgImportRecord("job", { description: "##  \n  " });
    expect(record).toEqual({});
  });

  it("trims, drops empties and non-strings, and dedupes a lane first-spelling-wins", () => {
    const { record } = sanitizeOrgImportRecord("job", {
      skillsRequired: ["  Go  ", "", 42, "ＧＯ", "TypeScript", "type script"],
    });
    expect(record).toEqual({ skillsRequired: ["Go", "TypeScript"] });
  });

  it("drops a cross-lane duplicate from skillsPreferred (required is the stronger claim)", () => {
    const { record } = sanitizeOrgImportRecord("job", {
      skillsRequired: ["Kubernetes"],
      skillsPreferred: ["kubernetes", "Terraform"],
    });
    expect(record).toEqual({ skillsRequired: ["Kubernetes"], skillsPreferred: ["Terraform"] });
  });

  it("removes a lane that sanitization empties (min(1) spells empty as absent)", () => {
    const { record } = sanitizeOrgImportRecord("job", {
      skillsRequired: ["Rust"],
      skillsPreferred: ["  rust "],
    });
    expect(record).toEqual({ skillsRequired: ["Rust"] });
  });

  it("clamps over-long arrays to their schema ceiling so the strict parse passes", () => {
    const skills = Array.from({ length: JOB_IMPORT_SKILLS_MAX_ITEMS + 1 }, (_, i) => `skill ${i}`);
    const questions = Array.from(
      { length: JOB_IMPORT_OPEN_QUESTIONS_MAX_ITEMS + 1 },
      (_, i) => `q${i}?`,
    );
    const { record } = sanitizeOrgImportRecord("job", {
      skillsRequired: skills,
      openQuestions: questions,
    });
    const parsed = jobImportFragmentSchema.parse(record);
    expect(parsed.skillsRequired).toEqual(skills.slice(0, JOB_IMPORT_SKILLS_MAX_ITEMS));
    expect(parsed.openQuestions).toEqual(questions.slice(0, JOB_IMPORT_OPEN_QUESTIONS_MAX_ITEMS));
  });
});

describe("sanitizeOrgImportRecord — R1 (company face)", () => {
  it("demotes stray intro headings against the company vocabulary and clamps facts/links", () => {
    const facts = Array.from({ length: COMPANY_IMPORT_FACTS_MAX_ITEMS + 2 }, (_, i) => ({
      label: `l${i}`,
      value: "v",
    }));
    const links = Array.from({ length: COMPANY_IMPORT_LINKS_MAX_ITEMS + 1 }, (_, i) => ({
      label: `l${i}`,
      url: `https://example.com/${i}`,
    }));
    const { record, drops } = sanitizeOrgImportRecord("company", {
      intro: "### どんな会社か\nGood company.\n### 沿革\nFounded in 1999.",
      facts,
      links,
    });
    const parsed = companyImportFragmentSchema.parse(record);
    expect(parsed.intro).toBe("### どんな会社か\nGood company.\n沿革\nFounded in 1999.");
    expect(parsed.facts).toHaveLength(COMPANY_IMPORT_FACTS_MAX_ITEMS);
    expect(parsed.links).toHaveLength(COMPANY_IMPORT_LINKS_MAX_ITEMS);
    expect(drops).toEqual([]);
  });

  it("passes non-object answers through untouched (shape is the boundary parse's verdict)", () => {
    expect(sanitizeOrgImportRecord("company", null)).toEqual({ record: null, drops: [] });
    expect(sanitizeOrgImportRecord("job", [1])).toEqual({ record: [1], drops: [] });
  });
});

describe("sanitizeOrgImportRecord — R2 (legal pre-lint on the brief candidates)", () => {
  it.each([
    ["meetCriteria", "35歳以下の方に会いたい"],
    ["declineCriteria", "国籍が日本以外の応募は見送る"],
    ["salaryLatitude", "既婚なら住宅手当分まで上げられる"],
    ["talkingPoints", "労働組合がないことを推す"],
  ])("drops only %s on a lexicon hit and reports it", (field, text) => {
    const { record, drops } = sanitizeOrgImportRecord("job", {
      description: "### Business and product\nBusiness overview.",
      skillsRequired: ["Accounting"],
      meetCriteria: "Always meet applicants who handled monthly closing independently",
      [field]: text,
    });
    expect(record).not.toHaveProperty(field);
    expect(drops).toEqual([{ field, reason: "prohibited" }]);
    const survived = record as Record<string, unknown>;
    expect(survived.description).toBe("### Business and product\nBusiness overview.");
    expect(survived.skillsRequired).toEqual(["Accounting"]);
    if (field !== "meetCriteria") {
      expect(survived.meetCriteria).toBe(
        "Always meet applicants who handled monthly closing independently",
      );
    }
  });

  it("keeps all four fields when the lexicon is silent", () => {
    const { record, drops } = sanitizeOrgImportRecord("job", {
      meetCriteria: "Monthly close experience",
      declineCriteria: "No practical accounting experience",
      salaryLatitude: "Up to the limit depending on experience",
      talkingPoints: "Scope of autonomy",
    });
    expect(drops).toEqual([]);
    expect(Object.keys(record as object).sort()).toEqual([
      "declineCriteria",
      "meetCriteria",
      "salaryLatitude",
      "talkingPoints",
    ]);
  });
});

describe("orgImportLengthViolations / dropOrgOverLimitFields — R3", () => {
  it("flags nothing on an in-ceiling record", () => {
    expect(
      orgImportLengthViolations("job", {
        meetCriteria: "a".repeat(JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH),
      }),
    ).toEqual([]);
  });

  it("drops a standalone over-ceiling field alone (job face)", () => {
    const record = {
      description: "### Business and product\nBody.",
      meetCriteria: "a".repeat(JOB_IMPORT_BRIEF_CANDIDATE_MAX_LENGTH + 1),
    };
    expect(orgImportLengthViolations("job", record)).toHaveLength(1);
    const { record: dropped, drops } = dropOrgOverLimitFields("job", record);
    expect(dropped).toEqual({ description: "### Business and product\nBody." });
    expect(drops).toEqual([{ field: "meetCriteria", reason: "over_limit" }]);
    expect(jobImportFragmentSchema.safeParse(dropped).success).toBe(true);
  });

  it("drops an over-ceiling string-lane ITEM, not the lane", () => {
    const record = { skillsRequired: ["Go", "x".repeat(201), "Rust"] };
    const { record: dropped, drops } = dropOrgOverLimitFields("job", record);
    expect(dropped).toEqual({ skillsRequired: ["Go", "Rust"] });
    expect(drops).toEqual([{ field: "skillsRequired.1", reason: "over_limit" }]);
  });

  it("drops a fact ENTRY whose value is over ceiling, once per entry (company face)", () => {
    const record = {
      intro: "Introduction text",
      facts: [
        { label: "Founded", value: "2013" },
        { label: "x".repeat(201), value: "y".repeat(201) },
      ],
    };
    const { record: dropped, drops } = dropOrgOverLimitFields("company", record);
    expect(dropped).toEqual({
      intro: "Introduction text",
      facts: [{ label: "Founded", value: "2013" }],
    });
    expect(drops).toEqual([{ field: "facts.1.label", reason: "over_limit" }]);
  });

  it("removes an array key that entry drops empty (min(1))", () => {
    const record = {
      intro: "Introduction text",
      links: [{ label: "x".repeat(201), url: "https://a.example" }],
    };
    const { record: dropped } = dropOrgOverLimitFields("company", record);
    expect(dropped).toEqual({ intro: "Introduction text" });
    expect(companyImportFragmentSchema.safeParse(dropped).success).toBe(true);
  });

  it("drops an over-ceiling intro alone (company face)", () => {
    const record = {
      intro: "a".repeat(20_001),
      facts: [{ label: "Founded", value: "2013" }],
    };
    const { record: dropped } = dropOrgOverLimitFields("company", record);
    expect(dropped).toEqual({ facts: [{ label: "Founded", value: "2013" }] });
  });
});
