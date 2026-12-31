import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { candidateProfileSchema, workEntrySchema } from "./candidate";
import {
  computeImportReview,
  ENTRY_SECTION_FIELDS,
  IMPORT_LABEL_ENTRY_KEY,
  IMPORT_NAME_ENTRY_KEY,
  IMPORT_PROFILE_LINK_KEY_PREFIX,
  IMPORT_SUMMARY_ENTRY_KEY,
  IMPORT_URL_ENTRY_KEY,
  importEntryKey,
  importLinkEntryKey,
  type ImportReviewSourceInput,
  isSameEntity,
  normalizeForIdentity,
  UNCLASSIFIED_BASICS_FIELDS,
} from "./candidate-conflicts";
import { type ImportFragment, importFragmentSchema } from "./import-source";
import { CANDIDATE_PROFILE_VERSION } from "./version";

const base = candidateProfileSchema.parse({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Manual" },
  work: [
    {
      name: "Acme Inc.",
      position: "Engineer",
      startDate: "2020-04-01",
      endDate: "2023-03-31",
      summary: "Manually entered achievement",
    },
    { name: "Beta Inc", position: "Lead", startDate: "2023-04" },
  ],
  skills: [{ name: "TypeScript" }],
  education: [
    { institution: "University of Tokyo", area: "CS", startDate: "2012-04", endDate: "2016-03" },
  ],
});

const work = (entry: Record<string, unknown>) => workEntrySchema.parse(entry);
const fragment = (raw: Record<string, unknown>): ImportFragment => importFragmentSchema.parse(raw);

function source(
  raw: Record<string, unknown>,
  overrides: Partial<ImportReviewSourceInput> = {},
): ImportReviewSourceInput {
  return { sourceId: "src-1", label: "resume.json", fragment: fragment(raw), ...overrides };
}

describe("normalizeForIdentity", () => {
  it("folds width, case and whitespace but keeps content", () => {
    expect(normalizeForIdentity("Ａｃｍｅ株式会社 ")).toBe("acme株式会社");
    expect(normalizeForIdentity("  Type   Script ")).toBe("type script");
  });
});

describe("isSameEntity", () => {
  const current = base.work?.[0];
  if (current === undefined) throw new Error("fixture");

  it("matches employment by normalized name and start month", () => {
    expect(
      isSameEntity(
        "work",
        current,
        work({ name: "ａｃｍｅ Inc.", position: "X", startDate: "2020-04" }),
      ),
    ).toBe(true);
    expect(
      isSameEntity(
        "work",
        current,
        work({ name: "Acme Inc.", position: "X", startDate: "2021-04" }),
      ),
    ).toBe(false);
    // A missing startDate is not enough evidence to split otherwise identical entities.
    expect(isSameEntity("work", current, work({ name: "Acme Inc.", position: "X" }))).toBe(true);
  });

  it("never matches across different companies", () => {
    expect(
      isSameEntity(
        "work",
        current,
        work({ name: "Gamma", position: "X", startDate: "2020-04-01" }),
      ),
    ).toBe(false);
  });

  it("matches skills on THE skill fold: kana⇄kana and whitespace respellings are one skill", () => {
    const skill = (name: string) => ({ name, provenance: "provided" as const });
    expect(isSameEntity("skills", skill("タイプスクリプト"), skill("たいぷすくりぷと"))).toBe(true);
    expect(isSameEntity("skills", skill("Type Script"), skill("ＴｙｐｅＳｃｒｉｐｔ"))).toBe(true);
    expect(isSameEntity("skills", skill("TypeScript"), skill("JavaScript"))).toBe(false);
  });

  it("matches certificates on the name fold alone — date/issuer differences never split the entity", () => {
    const certificate = (entry: { name: string; date?: string; issuer?: string }) => ({
      provenance: "provided" as const,
      ...entry,
    });
    expect(
      isSameEntity(
        "certificates",
        certificate({ name: "ボイラー技士", date: "2016-10", issuer: "IPA" }),
        certificate({ name: "ぼいらー技士", date: "2020-04", issuer: "Another issuer" }),
      ),
    ).toBe(true);
    expect(
      isSameEntity(
        "certificates",
        certificate({ name: "AWS SAA" }),
        certificate({ name: "ａｗｓ　ＳＡＡ" }),
      ),
    ).toBe(true);
    expect(
      isSameEntity(
        "certificates",
        certificate({ name: "Applied IT" }),
        certificate({ name: "IT Fundamentals" }),
      ),
    ).toBe(false);
  });
});

describe("computeImportReview", () => {
  it("kana variants of an existing skill produce a name conflict rather than a new skill", () => {
    const current = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Manual" },
      skills: [{ name: "タイプスクリプト", proficiency: { scale: "mw7", level: 3 } }],
    });
    const review = computeImportReview(current, [
      source({ skills: [{ name: "たいぷすくりぷと" }] }),
    ]);
    expect(review.news).toEqual([]);
    expect(review.conflicts).toHaveLength(1);
    expect(review.conflicts[0]?.section).toBe("skills");
    expect(review.conflicts[0]?.index).toBe(0);
    expect(review.conflicts[0]?.fields).toMatchObject([
      { field: "name", currentValue: "タイプスクリプト", draftValue: "たいぷすくりぷと" },
    ]);
  });

  it("identical skill spelling and normalized identity yield a duplicate", () => {
    const current = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Manual" },
      skills: [{ name: "Type Script" }],
    });
    const review = computeImportReview(current, [
      source({ skills: [{ name: "ＴｙｐｅＳｃｒｉｐｔ" }] }),
    ]);
    expect(review.news).toEqual([]);
    // The verbatim spelling differs, so the reviewer still gets the name chip;
    // an IDENTICAL spelling would fall through to duplicates instead.
    expect(review.conflicts).toHaveLength(1);
    const identical = computeImportReview(current, [source({ skills: [{ name: "Type Script" }] })]);
    expect(identical.news).toEqual([]);
    expect(identical.conflicts).toEqual([]);
    expect(identical.duplicates).toHaveLength(1);
  });

  it("kana variants of one certificate with different dates or issuers produce conflicts", () => {
    const current = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Manual" },
      certificates: [{ name: "ボイラー技士", date: "2016-10", issuer: "IPA" }],
    });
    const review = computeImportReview(current, [
      source({
        certificates: [{ name: "ぼいらー技士", date: "2020-04", issuer: "Another issuer" }],
      }),
    ]);
    expect(review.news).toEqual([]);
    expect(review.conflicts).toHaveLength(1);
    expect(review.conflicts[0]?.section).toBe("certificates");
    expect(review.conflicts[0]?.index).toBe(0);
    expect(review.conflicts[0]?.fields).toMatchObject([
      { field: "name", currentValue: "ボイラー技士", draftValue: "ぼいらー技士" },
      { field: "date", currentValue: "2016-10", draftValue: "2020-04" },
      { field: "issuer", currentValue: "IPA", draftValue: "Another issuer" },
    ]);
  });

  it("compares education.level even when studyType has no mapping (ADR-0176)", () => {
    expect(ENTRY_SECTION_FIELDS.education).toEqual([
      "institution",
      "area",
      "studyType",
      "level",
      "startDate",
      "endDate",
      "current",
    ]);
    const current = candidateProfileSchema.parse({
      schemaVersion: "4.3.0",
      basics: { name: "Taro Manual" },
      education: [
        { institution: "X University", studyType: "MBA", level: "master", startDate: "2012-04" },
      ],
    });
    const review = computeImportReview(current, [
      source({
        education: [
          {
            institution: "X University",
            studyType: "MBA",
            level: "doctorate",
            startDate: "2012-04",
          },
        ],
      }),
    ]);
    expect(review.conflicts).toHaveLength(1);
    expect(review.conflicts[0]?.section).toBe("education");
    expect(review.conflicts[0]?.fields.map((field) => field.field)).toContain("level");
  });

  it("the three additional sections compare titles and URLs only and treat hidden prose changes as duplicates", () => {
    expect(ENTRY_SECTION_FIELDS.publications).toEqual(["name", "url"]);
    expect(ENTRY_SECTION_FIELDS.projects).toEqual(["name", "url"]);
    expect(ENTRY_SECTION_FIELDS.volunteer).toEqual(["organization", "url"]);

    const current = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Manual" },
      publications: [
        {
          name: "Introduction to distributed systems",
          summary: "Current summary",
          url: "https://example.com/pub",
        },
      ],
      projects: [
        { name: "matchwire", description: "Current description", url: "https://example.com/app" },
      ],
      volunteer: [
        {
          organization: "Code for Japan",
          summary: "Current summary",
          url: "https://example.com/npo",
        },
      ],
    });
    const review = computeImportReview(current, [
      source({
        publications: [
          {
            name: "Introduction to distributed systems",
            summary: "Imported summary",
            url: "https://example.com/pub",
          },
        ],
        projects: [
          {
            name: "matchwire",
            description: "Imported description",
            url: "https://example.com/app",
          },
        ],
        volunteer: [
          {
            organization: "Code for Japan",
            summary: "Imported summary",
            url: "https://example.com/npo",
          },
        ],
      }),
    ]);
    expect(review.conflicts).toHaveLength(0);
    expect(review.duplicates.map((entry) => entry.section)).toEqual([
      "publications",
      "projects",
      "volunteer",
    ]);

    const exposedDifference = computeImportReview(current, [
      source({
        projects: [
          {
            name: "matchwire",
            description: "Imported description",
            url: "https://example.com/new",
          },
        ],
      }),
    ]);
    expect(exposedDifference.conflicts[0]?.fields).toMatchObject([
      {
        field: "url",
        currentValue: "https://example.com/app",
        draftValue: "https://example.com/new",
      },
    ]);
  });

  it("classifies new entries, silent duplicates and per-field conflicts", () => {
    const review = computeImportReview(base, [
      source({
        work: [
          // Same entity, differing position + summary → conflict.
          {
            name: "Acme Inc.",
            position: "Senior Engineer",
            startDate: "2020-04-01",
            endDate: "2023-03-31",
            summary: "Imported achievement",
          },
          // Fresh employer → new.
          { name: "Gamma LLC", position: "Staff", startDate: "2024-01" },
        ],
        skills: [
          // Same identity (normalized name), no differing exposed string → duplicate.
          { name: "TypeScript" },
          { name: "Go" },
        ],
      }),
    ]);

    expect(review.news.map((entry) => entry.section)).toEqual(["work", "skills"]);
    expect(review.duplicates).toHaveLength(1);
    expect(review.conflicts).toHaveLength(1);
    const conflict = review.conflicts[0];
    if (conflict === undefined) throw new Error("expected a conflict");
    expect(conflict.section).toBe("work");
    expect(conflict.index).toBe(0);
    expect(conflict.sourceLabel).toBe("resume.json");
    expect(conflict.fields.map((field) => field.field).sort()).toEqual(["position", "summary"]);
    const summaryField = conflict.fields.find((field) => field.field === "summary");
    expect(summaryField?.currentValue).toBe("Manually entered achievement");
    expect(summaryField?.draftValue).toBe("Imported achievement");
  });

  it("treats a draft filling an absent field as a conflict (default keeps absence)", () => {
    const review = computeImportReview(base, [
      source({
        work: [{ name: "Beta Inc", position: "Lead", startDate: "2023-04", summary: "Addition" }],
      }),
    ]);
    expect(review.conflicts).toHaveLength(1);
    expect(review.conflicts[0]?.fields).toMatchObject([
      { field: "summary", currentValue: undefined, draftValue: "Addition" },
    ]);
  });

  it("skips entries already resolved in an earlier review pass", () => {
    const entry = work({ name: "Gamma LLC", position: "Staff", startDate: "2024-01" });
    const key = importEntryKey("work", entry);
    const review = computeImportReview(base, [
      source({ work: [entry] }, { resolved: { [key]: "applied" } }),
    ]);
    expect(review.news).toHaveLength(0);
    expect(review.conflicts).toHaveLength(0);
    expect(review.duplicates).toHaveLength(0);
  });

  it("collapses the same claim arriving from two sources into ONE card holding both (never a silent drop)", () => {
    const entry = work({ name: "Gamma LLC", position: "Staff", startDate: "2024-01" });
    const review = computeImportReview(base, [
      source({ work: [entry] }, { sourceId: "a", label: "a.json" }),
      source({ work: [{ ...entry, name: "ｇａｍｍａ LLC" }] }, { sourceId: "b", label: "b.json" }),
    ]);
    expect(review.news).toHaveLength(1);
    const key = importEntryKey("work", entry);
    expect(review.news[0]?.sourceId).toBe("a");
    expect(review.news[0]?.holders).toEqual([
      { sourceId: "a", sourceLabel: "a.json", entryKey: key },
      { sourceId: "b", sourceLabel: "b.json", entryKey: key },
    ]);
    // Every holder rides the card; only a repeated key WITHIN one source is a duplicate.
    expect(review.duplicates).toEqual([]);
    const withinSource = computeImportReview(base, [
      source({ work: [entry, entry] }, { sourceId: "a", label: "a.json" }),
    ]);
    expect(withinSource.news).toHaveLength(1);
    expect(withinSource.duplicates).toEqual([{ section: "work", entryKey: key, sourceId: "a" }]);
  });
});

describe("computeImportReview — basics summary draft", () => {
  it("current summary blank + drafted summary → ONE card carrying the sentinel key", () => {
    const review = computeImportReview(base, [
      source({ basics: { summary: "I have five years of experience in payments." } }),
    ]);
    expect(review.summary).toEqual({
      entryKey: IMPORT_SUMMARY_ENTRY_KEY,
      draftValue: "I have five years of experience in payments.",
      sourceId: "src-1",
      sourceLabel: "resume.json",
      sourceIds: ["src-1"],
      values: [
        {
          value: "I have five years of experience in payments.",
          sourceId: "src-1",
          sourceLabel: "resume.json",
          sourceIds: ["src-1"],
        },
      ],
    });
    // basics stays out of the entry-section arrays — the card is its own lane.
    expect(review.news).toHaveLength(0);
    expect(review.conflicts).toHaveLength(0);
  });

  it("a non-empty current summary suppresses the card (fill-the-blank only, never overwrite)", () => {
    const withSummary = candidateProfileSchema.parse({
      ...base,
      basics: { name: "Taro Manual", summary: "Manual introduction" },
    });
    const review = computeImportReview(withSummary, [
      source({ basics: { summary: "Imported introduction" } }),
    ]);
    expect(review.summary).toBeNull();
    // A whitespace-only current summary still counts as blank.
    const blankish = candidateProfileSchema.parse({
      ...base,
      basics: { name: "Taro Manual", summary: "  " },
    });
    expect(
      computeImportReview(blankish, [source({ basics: { summary: "Imported introduction" } })])
        .summary?.draftValue,
    ).toBe("Imported introduction");
  });

  it("an applied or dismissed resolution consumes the card; a blank draft never raises one", () => {
    for (const resolution of ["applied", "dismissed"] as const) {
      const review = computeImportReview(base, [
        source(
          { basics: { summary: "Imported introduction" } },
          { resolved: { [IMPORT_SUMMARY_ENTRY_KEY]: resolution } },
        ),
      ]);
      expect(review.summary).toBeNull();
    }
    expect(computeImportReview(base, [source({ basics: { summary: "  " } })]).summary).toBeNull();
    expect(computeImportReview(base, [source({ work: [] })]).summary).toBeNull();
    // A padded stored draft is offered trimmed — the card shows exactly what an apply writes.
    expect(
      computeImportReview(base, [source({ basics: { summary: "  Imported introduction  " } })])
        .summary?.draftValue,
    ).toBe("Imported introduction");
  });

  it("N holding sources collapse into one card listing every holder for group resolution", () => {
    const review = computeImportReview(base, [
      source({ basics: { summary: "First source draft" } }, { sourceId: "a", label: "a.json" }),
      source({ basics: { summary: "Other source draft" } }, { sourceId: "b", label: "b.json" }),
      source(
        { basics: { summary: "Resolved draft" } },
        { sourceId: "c", label: "c.json", resolved: { [IMPORT_SUMMARY_ENTRY_KEY]: "dismissed" } },
      ),
    ]);
    expect(review.summary?.draftValue).toBe("First source draft");
    expect(review.summary?.sourceId).toBe("a");
    expect(review.summary?.sourceLabel).toBe("a.json");
    expect(review.summary?.sourceIds).toEqual(["a", "b"]);
  });
});

describe("computeImportReview — basics label (headline) draft", () => {
  it("a drafted headline differing from the current one raises ONE card with the sentinel key", () => {
    const review = computeImportReview(base, [
      source({ basics: { label: "Lead payments engineer" } }),
    ]);
    expect(review.label).toEqual({
      entryKey: IMPORT_LABEL_ENTRY_KEY,
      draftValue: "Lead payments engineer",
      sourceId: "src-1",
      sourceLabel: "resume.json",
      sourceIds: ["src-1"],
      values: [
        {
          value: "Lead payments engineer",
          sourceId: "src-1",
          sourceLabel: "resume.json",
          sourceIds: ["src-1"],
        },
      ],
      overwrite: false,
    });
    expect(review.news).toHaveLength(0);
    expect(review.conflicts).toHaveLength(0);
  });

  it("unlike the summary, a FILLED current headline still gets a differing draft offered", () => {
    const withLabel = candidateProfileSchema.parse({
      ...base,
      basics: { name: "Taro Manual", label: "Backend Engineer" },
    });
    const review = computeImportReview(withLabel, [
      source({ basics: { label: "Lead payments engineer" } }),
    ]);
    expect(review.label?.draftValue).toBe("Lead payments engineer");
  });

  it("overwrite reflects the CURRENT headline: blank → false, filled-and-differing → true", () => {
    // Blank current headline: the card fills an empty slot — not a replacement.
    expect(
      computeImportReview(base, [source({ basics: { label: "Lead payments engineer" } })]).label
        ?.overwrite,
    ).toBe(false);
    // Whitespace-only counts as blank — the same trim as the card's own gate.
    const padded = candidateProfileSchema.parse({
      ...base,
      basics: { name: "Taro Manual", label: "   " },
    });
    expect(
      computeImportReview(padded, [source({ basics: { label: "Lead payments engineer" } })]).label
        ?.overwrite,
    ).toBe(false);
    const filled = candidateProfileSchema.parse({
      ...base,
      basics: { name: "Taro Manual", label: "Backend Engineer" },
    });
    expect(
      computeImportReview(filled, [source({ basics: { label: "Lead payments engineer" } })]).label
        ?.overwrite,
    ).toBe(true);
  });

  it("a draft equal to the current headline raises no card (nothing to offer)", () => {
    const withLabel = candidateProfileSchema.parse({
      ...base,
      basics: { name: "Taro Manual", label: "Lead payments engineer" },
    });
    expect(
      computeImportReview(withLabel, [source({ basics: { label: "Lead payments engineer" } })])
        .label,
    ).toBeNull();
    // Trim-equal counts as equal — padding is not a difference.
    expect(
      computeImportReview(withLabel, [source({ basics: { label: "  Lead payments engineer  " } })])
        .label,
    ).toBeNull();
  });

  it("an applied or dismissed resolution consumes the card; a blank draft never raises one", () => {
    for (const resolution of ["applied", "dismissed"] as const) {
      const review = computeImportReview(base, [
        source(
          { basics: { label: "Lead payments engineer" } },
          { resolved: { [IMPORT_LABEL_ENTRY_KEY]: resolution } },
        ),
      ]);
      expect(review.label).toBeNull();
    }
    expect(computeImportReview(base, [source({ basics: { label: "  " } })]).label).toBeNull();
    expect(computeImportReview(base, [source({ work: [] })]).label).toBeNull();
  });

  it("N holders collapse into one card; a same-as-current holder still joins the group consumption", () => {
    const withLabel = candidateProfileSchema.parse({
      ...base,
      basics: { name: "Taro Manual", label: "Current headline" },
    });
    const review = computeImportReview(withLabel, [
      source({ basics: { label: "Current headline" } }, { sourceId: "a", label: "a.json" }),
      source({ basics: { label: "New headline" } }, { sourceId: "b", label: "b.json" }),
      source(
        { basics: { label: "Resolved headline" } },
        { sourceId: "c", label: "c.json", resolved: { [IMPORT_LABEL_ENTRY_KEY]: "dismissed" } },
      ),
    ]);
    // The representative is the first DIFFERING holder; the group lists every unresolved holder.
    expect(review.label?.draftValue).toBe("New headline");
    expect(review.label?.sourceId).toBe("b");
    expect(review.label?.sourceLabel).toBe("b.json");
    expect(review.label?.sourceIds).toEqual(["a", "b"]);
  });

  it("label and summary drafts ride independently in one review", () => {
    const review = computeImportReview(base, [
      source({ basics: { label: "Lead payments engineer", summary: "Five years in payments." } }),
    ]);
    expect(review.label?.draftValue).toBe("Lead payments engineer");
    expect(review.summary?.draftValue).toBe("Five years in payments.");
  });
});

describe("computeImportReview — basics name draft", () => {
  /** Sign-up collects no name, so a fresh profile arrives blank. */
  const nameless = candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: {},
  });

  it("current name blank + drafted name → ONE card carrying the sentinel key", () => {
    const review = computeImportReview(nameless, [source({ basics: { name: "Hana Import" } })]);
    expect(review.name).toEqual({
      entryKey: IMPORT_NAME_ENTRY_KEY,
      draftValue: "Hana Import",
      sourceId: "src-1",
      sourceLabel: "resume.json",
      sourceIds: ["src-1"],
      values: [
        {
          value: "Hana Import",
          sourceId: "src-1",
          sourceLabel: "resume.json",
          sourceIds: ["src-1"],
        },
      ],
    });
    // basics stays out of the entry-section arrays — the card is its own lane.
    expect(review.news).toHaveLength(0);
    expect(review.conflicts).toHaveLength(0);
  });

  it("a filled current name suppresses the card even for a DIFFERING draft (identity, never overwrite)", () => {
    const review = computeImportReview(base, [source({ basics: { name: "Hana Import" } })]);
    expect(review.name).toBeNull();
    // A whitespace-only current name still counts as blank. The contract's
    // trimmed pattern refuses storing one, so this pins the defensive form
    // of the pure function only — hence the cast fixture.
    const blankish = { ...nameless, basics: { name: "  " } } as typeof nameless;
    expect(
      computeImportReview(blankish, [source({ basics: { name: "Hana Import" } })]).name?.draftValue,
    ).toBe("Hana Import");
  });

  it("an applied or dismissed resolution consumes the card; a blank draft never raises one", () => {
    for (const resolution of ["applied", "dismissed"] as const) {
      const review = computeImportReview(nameless, [
        source(
          { basics: { name: "Hana Import" } },
          { resolved: { [IMPORT_NAME_ENTRY_KEY]: resolution } },
        ),
      ]);
      expect(review.name).toBeNull();
    }
    // A whitespace-only drafted name never raises a card. The fragment
    // contract's trimmed pattern refuses storing one, so this pins the pure
    // function's defensive trim — the fixture bypasses the boundary parse.
    const padded: ImportFragment = { basics: { name: "  " } as ImportFragment["basics"] };
    expect(
      computeImportReview(nameless, [{ sourceId: "src-1", label: "resume.json", fragment: padded }])
        .name,
    ).toBeNull();
    expect(computeImportReview(nameless, [source({ work: [] })]).name).toBeNull();
  });

  it("N holding sources collapse into one card listing every holder for group resolution", () => {
    const review = computeImportReview(nameless, [
      source({ basics: { name: "First name" } }, { sourceId: "a", label: "a.json" }),
      source({ basics: { name: "Other source name" } }, { sourceId: "b", label: "b.json" }),
      source(
        { basics: { name: "Resolved name" } },
        { sourceId: "c", label: "c.json", resolved: { [IMPORT_NAME_ENTRY_KEY]: "dismissed" } },
      ),
    ]);
    expect(review.name?.draftValue).toBe("First name");
    expect(review.name?.sourceId).toBe("a");
    expect(review.name?.sourceLabel).toBe("a.json");
    expect(review.name?.sourceIds).toEqual(["a", "b"]);
  });

  it("name, label and summary drafts ride independently in one review", () => {
    const review = computeImportReview(nameless, [
      source({
        basics: {
          name: "Hana Import",
          label: "Lead payments engineer",
          summary: "Five years in payments domain.",
        },
      }),
    ]);
    expect(review.name?.draftValue).toBe("Hana Import");
    expect(review.label?.draftValue).toBe("Lead payments engineer");
    expect(review.summary?.draftValue).toBe("Five years in payments domain.");
  });
});

describe("computeImportReview — basics url (link) draft", () => {
  /** The links section is the sole URL editing surface, so a fresh profile carries no url. */
  const linkless = candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: {},
  });
  const DRAFT_URL = "https://hanako.example.com/";

  it("current url blank + drafted url → ONE card carrying the sentinel key", () => {
    const review = computeImportReview(linkless, [source({ basics: { url: DRAFT_URL } })]);
    expect(review.url).toEqual({
      entryKey: IMPORT_URL_ENTRY_KEY,
      draftValue: DRAFT_URL,
      sourceId: "src-1",
      sourceLabel: "resume.json",
      sourceIds: ["src-1"],
      values: [
        { value: DRAFT_URL, sourceId: "src-1", sourceLabel: "resume.json", sourceIds: ["src-1"] },
      ],
    });
    // basics stays out of the entry-section arrays — the card is its own lane.
    expect(review.news).toHaveLength(0);
    expect(review.conflicts).toHaveLength(0);
  });

  it("a filled current url suppresses the card even for a DIFFERING draft (fill-the-blank only)", () => {
    const linked = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { url: "https://taro.example.com/" },
    });
    expect(computeImportReview(linked, [source({ basics: { url: DRAFT_URL } })]).url).toBeNull();
  });

  it("an applied or dismissed resolution consumes the card; a blank draft never raises one", () => {
    for (const resolution of ["applied", "dismissed"] as const) {
      const review = computeImportReview(linkless, [
        source(
          { basics: { url: DRAFT_URL } },
          { resolved: { [IMPORT_URL_ENTRY_KEY]: resolution } },
        ),
      ]);
      expect(review.url).toBeNull();
    }
    // A whitespace-only drafted url never raises a card. The fragment
    // contract's z.url() refuses storing one, so this pins the pure
    // function's defensive trim — the fixture bypasses the boundary parse.
    const padded: ImportFragment = { basics: { url: "  " } as ImportFragment["basics"] };
    expect(
      computeImportReview(linkless, [{ sourceId: "src-1", label: "resume.json", fragment: padded }])
        .url,
    ).toBeNull();
    expect(computeImportReview(linkless, [source({ work: [] })]).url).toBeNull();
  });

  it("a draft that normalize-matches a link already in profiles is never re-proposed", () => {
    // The links section's dedupe normalization (`parseLinkUrl(url)?.url ?? url`)
    // equates spelling variants: URL.href lowercases the host and restores the
    // root-path slash the extractor may have dropped.
    const keeping = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { profiles: [{ network: "web", url: "https://Hanako.example.com" }] },
    });
    expect(computeImportReview(keeping, [source({ basics: { url: DRAFT_URL } })]).url).toBeNull();
    // A genuinely new link still raises the card over the kept ones.
    expect(
      computeImportReview(keeping, [source({ basics: { url: "https://blog.example.com/" } })]).url
        ?.draftValue,
    ).toBe("https://blog.example.com/");
  });

  it("N holding sources collapse into one card listing every holder for group resolution", () => {
    const review = computeImportReview(linkless, [
      source({ basics: { url: "https://first.example.com/" } }, { sourceId: "a", label: "a.json" }),
      source(
        { basics: { url: "https://second.example.com/" } },
        { sourceId: "b", label: "b.json" },
      ),
      source(
        { basics: { url: "https://resolved.example.com/" } },
        { sourceId: "c", label: "c.json", resolved: { [IMPORT_URL_ENTRY_KEY]: "dismissed" } },
      ),
    ]);
    expect(review.url?.draftValue).toBe("https://first.example.com/");
    expect(review.url?.sourceId).toBe("a");
    expect(review.url?.sourceLabel).toBe("a.json");
    expect(review.url?.sourceIds).toEqual(["a", "b"]);
  });

  it("name, label, summary and url drafts ride independently in one review", () => {
    const review = computeImportReview(linkless, [
      source({
        basics: {
          name: "Hana Import",
          label: "Lead payments engineer",
          summary: "Five years in payments domain.",
          url: DRAFT_URL,
        },
      }),
    ]);
    expect(review.name?.draftValue).toBe("Hana Import");
    expect(review.label?.draftValue).toBe("Lead payments engineer");
    expect(review.summary?.draftValue).toBe("Five years in payments domain.");
    expect(review.url?.draftValue).toBe(DRAFT_URL);
  });
});

describe("combines drafts from multiple sources sharing one entryKey into one card", () => {
  it("combines distinct items from several sources into one review (AC1)", () => {
    const review = computeImportReview(base, [
      source(
        { work: [{ name: "Gamma LLC", position: "Staff", startDate: "2024-01" }] },
        { sourceId: "a", label: "a.json" },
      ),
      source({ skills: [{ name: "Go" }] }, { sourceId: "b", label: "b.json" }),
    ]);
    expect(review.news.map((entry) => [entry.section, entry.sourceId])).toEqual([
      ["work", "a"],
      ["skills", "b"],
    ]);
    expect(review.duplicates).toEqual([]);
  });

  it("shows both attributed work.summary choices on one new card for two sources sharing a key", () => {
    const claim = { name: "Gamma LLC", position: "Staff", startDate: "2024-01" };
    const review = computeImportReview(base, [
      // Registration order b→a on purpose: the card is canonical, not first-come.
      source(
        { work: [{ ...claim, summary: "Achievement B" }] },
        { sourceId: "b", label: "b.json" },
      ),
      source(
        { work: [{ ...claim, summary: "Achievement A" }] },
        { sourceId: "a", label: "a.json" },
      ),
    ]);
    expect(review.news).toHaveLength(1);
    const card = review.news[0];
    expect(card?.sourceId).toBe("a");
    expect(card?.holders.map((holder) => holder.sourceId)).toEqual(["a", "b"]);
    expect(card?.variantFields).toMatchObject([
      {
        field: "summary",
        options: [
          { value: "Achievement A", sourceId: "a", sourceLabel: "a.json" },
          { value: "Achievement B", sourceId: "b", sourceLabel: "b.json" },
        ],
      },
    ]);
    // The card's entry carries the canonical default — options[0].
    expect((card!.entry as { summary?: string }).summary).toBe("Achievement A");
  });

  it("shows structured skills.proficiency differences as labeled level choices", () => {
    const current = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Taro Manual" },
      skills: [{ name: "Go", proficiency: { scale: "mw7", level: 3 } }],
    });
    const review = computeImportReview(current, [
      source(
        { skills: [{ name: "Go", proficiency: { scale: "mw7", level: 7 } }] },
        { sourceId: "b", label: "b.json" },
      ),
      source(
        { skills: [{ name: "Go", proficiency: { scale: "mw7", level: 5 } }] },
        { sourceId: "a", label: "a.json" },
      ),
    ]);
    expect(review.conflicts).toHaveLength(1);
    expect(review.duplicates).toEqual([]);
    expect(review.conflicts[0]?.fields).toMatchObject([
      {
        field: "proficiency",
        currentValue: "3",
        draftValue: "5",
        options: [
          { value: "5", sourceId: "a" },
          { value: "7", sourceId: "b" },
        ],
      },
    ]);
  });

  it("offers both publication URLs and fills in fields supplied by just one source", () => {
    const claim = { name: "Introduction to distributed systems" };
    const review = computeImportReview(base, [
      source(
        { publications: [{ ...claim, url: "https://b.example.com/" }] },
        { sourceId: "b", label: "b.json" },
      ),
      source({ publications: [claim] }, { sourceId: "a", label: "a.json" }),
    ]);
    expect(review.news).toHaveLength(1);
    const card = review.news[0];
    // Only ONE distinct value → no variant; the value rides the entry itself
    // (complementary fill of a field the canonical-first holder left blank).
    expect(card?.variantFields).toEqual([]);
    expect((card!.entry as { url?: string }).url).toBe("https://b.example.com/");
    expect(card?.holders.map((holder) => holder.sourceId)).toEqual(["a", "b"]);
  });

  it("combines conflicts against the same current entry even across distinct source keys", () => {
    const review = computeImportReview(base, [
      source(
        {
          work: [
            {
              name: "Acme Inc.",
              position: "Principal Engineer",
              startDate: "2020-04-01",
              endDate: "2023-03-31",
            },
          ],
        },
        { sourceId: "b", label: "b.json" },
      ),
      source(
        {
          work: [
            {
              name: "Acme Inc.",
              position: "Senior Engineer",
              startDate: "2020-04-01",
              endDate: "2023-03-31",
            },
          ],
        },
        { sourceId: "a", label: "a.json" },
      ),
    ]);
    expect(review.conflicts).toHaveLength(1);
    const card = review.conflicts[0];
    expect(card?.section).toBe("work");
    expect(card?.index).toBe(0);
    // Two holders with two DIFFERENT draft keys folded onto one current entry.
    expect(card?.holders.map((holder) => holder.sourceId)).toEqual(["a", "b"]);
    expect(new Set(card?.holders.map((holder) => holder.entryKey)).size).toBe(2);
    expect(card?.fields).toMatchObject([
      {
        field: "position",
        currentValue: "Engineer",
        draftValue: "Senior Engineer",
        options: [
          { value: "Senior Engineer", sourceId: "a", sourceLabel: "a.json" },
          { value: "Principal Engineer", sourceId: "b", sourceLabel: "b.json" },
        ],
      },
    ]);
  });
});

describe("multiple values on basics cards", () => {
  const nameless = candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: {},
  });

  it("shows both attributed choices on summary, label, name and URL cards when sources disagree", () => {
    const review = computeImportReview(nameless, [
      source(
        {
          basics: {
            name: "Name B",
            label: "Headline B",
            summary: "Introduction B",
            url: "https://b.example.com/",
          },
        },
        { sourceId: "b", label: "b.json" },
      ),
      source(
        {
          basics: {
            name: "Name A",
            label: "Headline A",
            summary: "Introduction A",
            url: "https://a.example.com/",
          },
        },
        { sourceId: "a", label: "a.json" },
      ),
    ]);
    for (const [card, values] of [
      [review.name, ["Name A", "Name B"]],
      [review.label, ["Headline A", "Headline B"]],
      [review.summary, ["Introduction A", "Introduction B"]],
      [review.url, ["https://a.example.com/", "https://b.example.com/"]],
    ] as const) {
      expect(card?.draftValue).toBe(values[0]);
      expect(card?.values).toMatchObject([
        { value: values[0], sourceId: "a", sourceLabel: "a.json", sourceIds: ["a"] },
        { value: values[1], sourceId: "b", sourceLabel: "b.json", sourceIds: ["b"] },
      ]);
      expect(card?.sourceIds).toEqual(["a", "b"]);
    }
  });

  it("equal source values produce one value listing every holder", () => {
    const review = computeImportReview(nameless, [
      source({ basics: { summary: "Same introduction" } }, { sourceId: "b", label: "b.json" }),
      source({ basics: { summary: "Same introduction" } }, { sourceId: "a", label: "a.json" }),
    ]);
    expect(review.summary?.values).toEqual([
      { value: "Same introduction", sourceId: "a", sourceLabel: "a.json", sourceIds: ["a", "b"] },
    ]);
  });
});

// Unless the reviewer picks a draft value, the current document loses no entry and changes no value. Applying a
// review means: news append at the tail; conflicts resolved with Current value touch nothing. So it suffices
// that (a) every conflict points at a real, same-entity current entry, (b) news never collide with current
// entries, (c) appending news leaves every current entry at its index, byte-equal.

const nameArb = fc.constantFrom("Acme", "Ａｃｍｅ", "Beta Corporation", "gamma", "Delta LLC");
const monthArb = fc.constantFrom("2019-01", "2020-04", "2020-04-15", "2023-11", undefined);
const textArb = fc.constantFrom(undefined, "did things", "Led", "shipped v2");

const workArb = fc.record(
  {
    name: nameArb,
    position: fc.constantFrom("Engineer", "Lead"),
    startDate: monthArb,
    summary: textArb,
  },
  { noNullPrototype: true },
);
const skillArb = fc.record({ name: nameArb }, { noNullPrototype: true });

function stripUndefined(entry: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined));
}

describe("current-value preservation invariant", () => {
  it("keeps every current entry intact when no draft value is chosen", () => {
    fc.assert(
      fc.property(
        fc.array(workArb, { maxLength: 5 }),
        fc.array(skillArb, { maxLength: 4 }),
        fc.array(workArb, { maxLength: 5 }),
        fc.array(skillArb, { maxLength: 4 }),
        (currentWork, currentSkills, draftWork, draftSkills) => {
          const current = candidateProfileSchema.parse({
            schemaVersion: CANDIDATE_PROFILE_VERSION,
            basics: { name: "P" },
            work: currentWork.map(stripUndefined),
            skills: currentSkills.map(stripUndefined),
          });
          const before = JSON.stringify([current.work, current.skills]);
          const review = computeImportReview(current, [
            source({
              work: draftWork.map(stripUndefined),
              skills: draftSkills.map(stripUndefined),
            }),
          ]);

          for (const conflict of review.conflicts) {
            const entries = current[conflict.section] ?? [];
            const matched = entries[conflict.index];
            expect(matched).toBeDefined();
            if (matched !== undefined) {
              expect(isSameEntity(conflict.section, matched, conflict.entry)).toBe(true);
            }
            for (const field of conflict.fields) {
              expect([...ENTRY_SECTION_FIELDS[conflict.section]]).toContain(field.field);
              expect(field.draftValue).not.toBe(field.currentValue);
            }
          }
          for (const news of review.news) {
            for (const entry of current[news.section] ?? []) {
              expect(isSameEntity(news.section, entry, news.entry)).toBe(false);
            }
          }
          // Apply the review without choosing any draft value: news append.
          const appliedWork = [
            ...(current.work ?? []),
            ...review.news.filter((n) => n.section === "work").map((n) => n.entry),
          ];
          const appliedSkills = [
            ...(current.skills ?? []),
            ...review.news.filter((n) => n.section === "skills").map((n) => n.entry),
          ];
          expect(
            JSON.stringify([
              appliedWork.slice(0, current.work?.length ?? 0),
              appliedSkills.slice(0, current.skills?.length ?? 0),
            ]),
          ).toBe(before);
          // The classification never mutated the inputs either.
          expect(JSON.stringify([current.work, current.skills])).toBe(before);
        },
      ),
    );
  });
});

const proficiencyArb = fc.constantFrom(
  undefined,
  { scale: "mw7" as const, level: 3 },
  { scale: "mw7" as const, level: 5 },
);
const richSkillArb = fc.record(
  { name: nameArb, proficiency: proficiencyArb },
  { noNullPrototype: true },
);
const basicsArb = fc.record(
  {
    summary: fc.constantFrom(undefined, "Introduction A", "Introduction B"),
    label: fc.constantFrom(undefined, "Heading A", "Heading B"),
    url: fc.constantFrom(undefined, "https://a.example.com", "https://b.example.com"),
    // The second list respells the first list's GitHub URL (host case folds
    // in normalization) so the permutation property exercises the URL fold.
    profiles: fc.constantFrom(
      undefined,
      [{ network: "GitHub", url: "https://github.com/alpha" }],
      [
        { network: "GitHub", url: "https://GitHub.com/alpha" },
        { network: "Web", url: "https://portfolio.example.com/" },
      ],
    ),
    location: fc.constantFrom(
      undefined,
      { countryCode: "JP" },
      { countryCode: "JP", region: "JP-13" },
    ),
  },
  { noNullPrototype: true },
);
const fragmentArb = fc.record(
  {
    work: fc.array(workArb.map(stripUndefined), { maxLength: 3 }),
    skills: fc.array(richSkillArb.map(stripUndefined), { maxLength: 3 }),
    basics: basicsArb.map(stripUndefined),
  },
  { noNullPrototype: true },
);

const PERMUTATIONS_3 = [
  [0, 1, 2],
  [0, 2, 1],
  [1, 0, 2],
  [1, 2, 0],
  [2, 0, 1],
  [2, 1, 0],
] as const;

function propertyInputs() {
  return [
    fc.array(workArb.map(stripUndefined), { maxLength: 4 }),
    fc.array(richSkillArb.map(stripUndefined), { maxLength: 3 }),
    fragmentArb,
    fragmentArb,
    fragmentArb,
  ] as const;
}

function parseInputs(
  currentWork: Record<string, unknown>[],
  currentSkills: Record<string, unknown>[],
  fragments: Record<string, unknown>[],
) {
  const current = candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "P" },
    work: currentWork,
    skills: currentSkills,
  });
  const sources = fragments.map(
    (raw, position): ImportReviewSourceInput => ({
      sourceId: `src-${position + 1}`,
      label: `s${position + 1}.json`,
      fragment: importFragmentSchema.parse(raw),
    }),
  );
  return { current, sources };
}

/** The test's own reading of one exposed field — trimmed text, proficiency by its level. */
function exposedText(entry: Record<string, unknown>, field: string): string | undefined {
  const value = entry[field];
  if (field === "proficiency" && typeof value === "object" && value !== null) {
    return String((value as { level: number }).level);
  }
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

describe("source permutation determinism", () => {
  it("every permutation of the same sources returns a deeply equal ImportReview", () => {
    fc.assert(
      fc.property(
        ...propertyInputs(),
        fc.constantFrom(...PERMUTATIONS_3),
        (currentWork, currentSkills, f1, f2, f3, permutation) => {
          const { current, sources } = parseInputs(currentWork, currentSkills, [f1, f2, f3]);
          const baseline = computeImportReview(current, sources);
          const permuted = computeImportReview(
            current,
            permutation.map((position) => sources[position] as ImportReviewSourceInput),
          );
          expect(permuted).toStrictEqual(baseline);
        },
      ),
    );
  });
});

describe("lossless import invariant", () => {
  it("every exposed unresolved value differing from current data appears as a card choice", () => {
    fc.assert(
      fc.property(...propertyInputs(), (currentWork, currentSkills, f1, f2, f3) => {
        const { current, sources } = parseInputs(currentWork, currentSkills, [f1, f2, f3]);
        const review = computeImportReview(current, sources);

        // Everything the review PRESENTS, per section×field: a news card's own
        // entry values, every variant option, and every conflict option.
        const presented = new Set<string>();
        const offer = (section: string, field: string, value: string) =>
          presented.add(JSON.stringify([section, field, value]));
        for (const news of review.news) {
          for (const field of ENTRY_SECTION_FIELDS[news.section]) {
            const value = exposedText(news.entry as Record<string, unknown>, field);
            if (value !== undefined) offer(news.section, field, value);
          }
          for (const variant of news.variantFields) {
            for (const option of variant.options) offer(news.section, variant.field, option.value);
          }
        }
        for (const conflict of review.conflicts) {
          for (const field of conflict.fields) {
            for (const option of field.options) offer(conflict.section, field.field, option.value);
          }
        }

        // Every source's first-per-key unresolved draft: each exposed value
        // differing from its matched current entry must be offered somewhere.
        for (const draftSource of sources) {
          for (const section of ["work", "skills"] as const) {
            const seen = new Set<string>();
            for (const entry of draftSource.fragment[section] ?? []) {
              const entryKey = importEntryKey(section, entry);
              if (seen.has(entryKey)) continue; // a within-source repeat adds nothing
              seen.add(entryKey);
              const matched = (current[section] ?? []).find((candidate) =>
                isSameEntity(section, candidate, entry),
              );
              for (const field of ENTRY_SECTION_FIELDS[section]) {
                const value = exposedText(entry as Record<string, unknown>, field);
                const needsNoOffer =
                  value === undefined ||
                  (matched !== undefined &&
                    exposedText(matched as Record<string, unknown>, field) === value);
                if (needsNoOffer) continue;
                expect(
                  presented.has(JSON.stringify([section, field, value])),
                  `${section}.${field} = ${value} should be shown`,
                ).toBe(true);
              }
            }
          }
        }
      }),
    );
  });
});

describe("exhaustive basics field classification", () => {
  it("lists only unclassified fields, currently location", () => {
    expect(UNCLASSIFIED_BASICS_FIELDS).toEqual(["location"]);
  });
});

describe("computeImportReview link drafts in basics.profiles", () => {
  it("creates links cards from profiles using normalized URL sentinel keys", () => {
    const review = computeImportReview(base, [
      source({ basics: { profiles: [{ network: "GitHub", url: "https://github.com/alpha" }] } }),
    ]);
    expect(review.links).toHaveLength(1);
    const card = review.links[0];
    expect(card?.entryKey).toBe(`${IMPORT_PROFILE_LINK_KEY_PREFIX}https://github.com/alpha`);
    expect(card?.entryKey).toBe(importLinkEntryKey("https://github.com/alpha"));
    expect(card?.draftValue).toBe("https://github.com/alpha");
    expect(card?.holders.map((holder) => holder.sourceId)).toEqual(["src-1"]);
    expect(card?.holders.every((holder) => holder.entryKey === card?.entryKey)).toBe(true);
    // A link draft never leaks into the entry sections or the basics cards.
    expect(review.news).toHaveLength(0);
    expect(review.url).toBeNull();
  });

  it("merges host case variants across two sources into one card listing all holders", () => {
    const review = computeImportReview(base, [
      source(
        { basics: { profiles: [{ network: "GitHub", url: "https://GitHub.com/alpha" }] } },
        { sourceId: "src-2", label: "b.json" },
      ),
      source({ basics: { profiles: [{ network: "GitHub", url: "https://github.com/alpha" }] } }),
    ]);
    expect(review.links).toHaveLength(1);
    const card = review.links[0];
    expect(card?.draftValue).toBe("https://github.com/alpha");
    // Canonical order (sourceId asc), whatever the input order was.
    expect(card?.holders.map((holder) => holder.sourceId)).toEqual(["src-1", "src-2"]);
    expect(card?.holders.map((holder) => holder.sourceLabel)).toEqual(["resume.json", "b.json"]);
    expect(card?.sourceId).toBe("src-1");
    expect(card?.sourceLabel).toBe("resume.json");
  });

  it("omits URLs already matching basics.url or basics.profiles after normalization", () => {
    const current = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: {
        name: "Taro Manual",
        url: "https://kept.example.com",
        profiles: [{ network: "GitHub", url: "https://github.com/kept" }],
      },
    });
    const review = computeImportReview(current, [
      source({
        basics: {
          profiles: [
            { network: "Web", url: "https://KEPT.example.com" },
            { network: "GitHub", url: "https://github.com/kept" },
            { network: "GitHub", url: "https://github.com/fresh" },
          ],
        },
      }),
    ]);
    expect(review.links.map((card) => card.draftValue)).toEqual(["https://github.com/fresh"]);
  });

  it("consumes resolved holders and removes cards when all holders resolve", () => {
    const key = importLinkEntryKey("https://github.com/alpha");
    const profiles = [{ network: "GitHub", url: "https://github.com/alpha" }];
    const half = computeImportReview(base, [
      source({ basics: { profiles } }, { resolved: { [key]: "dismissed" } }),
      source({ basics: { profiles } }, { sourceId: "src-2", label: "b.json" }),
    ]);
    expect(half.links).toHaveLength(1);
    expect(half.links[0]?.holders.map((holder) => holder.sourceId)).toEqual(["src-2"]);
    const done = computeImportReview(base, [
      source({ basics: { profiles } }, { resolved: { [key]: "applied" } }),
      source(
        { basics: { profiles } },
        { sourceId: "src-2", label: "b.json", resolved: { [key]: "dismissed" } },
      ),
    ]);
    expect(done.links).toHaveLength(0);
  });

  it("deduplicates normalized URLs within a source and skips missing or empty URLs", () => {
    const review = computeImportReview(base, [
      source({
        basics: {
          profiles: [
            { network: "GitHub", url: "https://github.com/alpha" },
            { network: "GitHub", url: "https://GITHUB.com/alpha" },
            { network: "X", username: "alpha" },
          ],
        },
      }),
    ]);
    expect(review.links).toHaveLength(1);
    expect(review.links[0]?.holders.map((holder) => holder.sourceId)).toEqual(["src-1"]);
  });
});

describe("computeImportReview unclassified basics fields", () => {
  it("creates an explicit unclassified card with location text and holder", () => {
    const review = computeImportReview(base, [
      source({ basics: { location: { countryCode: "JP", region: "JP-13" } } }),
    ]);
    expect(review.unclassified).toHaveLength(1);
    const card = review.unclassified[0];
    expect(card?.entryKey).toBe("basics:location");
    expect(card?.field).toBe("location");
    expect(card?.values).toEqual(["JP / JP-13"]);
    expect(card?.holders).toEqual([
      { sourceId: "src-1", sourceLabel: "resume.json", entryKey: "basics:location" },
    ]);
    // location never becomes a basics card or an entry draft.
    expect(review.news).toHaveLength(0);
    expect(review.conflicts).toHaveLength(0);
  });

  it("consumes resolved locations and skips fragments without location", () => {
    expect(
      computeImportReview(base, [source({ basics: { name: "Import" } })]).unclassified,
    ).toEqual([]);
    const review = computeImportReview(base, [
      source(
        { basics: { location: { countryCode: "JP" } } },
        { resolved: { "basics:location": "dismissed" } },
      ),
    ]);
    expect(review.unclassified).toEqual([]);
  });

  it("combines locations from multiple sources into one card listing distinct values", () => {
    const review = computeImportReview(base, [
      source(
        { basics: { location: { countryCode: "JP" } } },
        { sourceId: "src-2", label: "b.json" },
      ),
      source({ basics: { location: { countryCode: "JP", region: "JP-13" } } }),
    ]);
    expect(review.unclassified).toHaveLength(1);
    const card = review.unclassified[0];
    expect(card?.holders.map((holder) => holder.sourceId)).toEqual(["src-1", "src-2"]);
    expect(card?.values).toEqual(["JP / JP-13", "JP"]);
  });
});

describe("lossless links and unclassified imports", () => {
  it("shows every unresolved new normalized URL in links and every location holder in unclassified cards", () => {
    fc.assert(
      fc.property(...propertyInputs(), (currentWork, currentSkills, f1, f2, f3) => {
        const { current, sources } = parseInputs(currentWork, currentSkills, [f1, f2, f3]);
        const review = computeImportReview(current, sources);
        const byKey = new Map(review.links.map((card) => [card.entryKey, card]));
        for (const draftSource of sources) {
          // parseInputs' current profile keeps no links and the sources carry
          // no resolutions, so every drafted URL must surface as a card.
          for (const profile of draftSource.fragment.basics?.profiles ?? []) {
            const url = (profile.url ?? "").trim();
            if (url === "") continue;
            const card = byKey.get(importLinkEntryKey(url));
            expect(card, `${url} should have a link card`).toBeDefined();
            expect(card?.holders.map((holder) => holder.sourceId)).toContain(draftSource.sourceId);
          }
          if (draftSource.fragment.basics?.location !== undefined) {
            const card = review.unclassified.find((entry) => entry.field === "location");
            expect(card?.holders.map((holder) => holder.sourceId)).toContain(draftSource.sourceId);
          }
        }
      }),
    );
  });
});
