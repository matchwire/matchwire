import { describe, expect, it } from "vitest";
import { importSourceErrorCodeSchema } from "./import-source";
import {
  COMPANY_IMPORT_ARRAY_LIMITS,
  COMPANY_IMPORT_INTRO_KEY,
  COMPANY_IMPORT_STRING_LIMITS,
  companyFactEntryKey,
  companyImportFragmentSchema,
  companyLinkEntryKey,
  CONNECTOR_SOURCE_KINDS,
  employerImportDraftSchema,
  importConnectorProviderSchema,
  JOB_BRIEF_IMPORT_ENTRY_KEYS,
  JOB_IMPORT_ARRAY_LIMITS,
  JOB_IMPORT_ENTRY_KEYS,
  JOB_IMPORT_STRING_LIMITS,
  jobImportFragmentSchema,
  jobImportQuestionEntryKey,
  orgImportSourceKindSchema,
} from "./employer-import";
import { stringLimitViolations } from "./string-limits";

/**
 * The employer-import contracts use face-specific fragment shapes
 * (strict, canonical value constraints) and the closed entry-key vocabulary.
 */

describe("orgImportSourceKindSchema", () => {
  it("accepts exactly url, file_document, pasted_text, and the two connector kinds", () => {
    expect(orgImportSourceKindSchema.parse("url")).toBe("url");
    expect(orgImportSourceKindSchema.parse("file_document")).toBe("file_document");
    expect(orgImportSourceKindSchema.parse("pasted_text")).toBe("pasted_text");
    expect(orgImportSourceKindSchema.parse("google_drive_file")).toBe("google_drive_file");
    expect(orgImportSourceKindSchema.parse("notion_page")).toBe("notion_page");
    // The candidate-only kinds never reach the employer tray.
    expect(orgImportSourceKindSchema.safeParse("lapras").success).toBe(false);
    expect(orgImportSourceKindSchema.safeParse("file_json_resume").success).toBe(false);
  });
});

describe("the connector provider vocabulary", () => {
  it("maps every provider to its tray row kind", () => {
    expect(importConnectorProviderSchema.options).toEqual(["google_drive", "notion"]);
    for (const provider of importConnectorProviderSchema.options) {
      expect(orgImportSourceKindSchema.parse(CONNECTOR_SOURCE_KINDS[provider])).toBe(
        CONNECTOR_SOURCE_KINDS[provider],
      );
    }
  });

  it("accepts connector_unauthorized in the shared failure vocabulary", () => {
    expect(importSourceErrorCodeSchema.parse("connector_unauthorized")).toBe(
      "connector_unauthorized",
    );
  });
});

describe("companyImportFragmentSchema", () => {
  it("accepts intro + facts + links with canonical constraints", () => {
    const fragment = companyImportFragmentSchema.parse({
      intro: "### About us\nWe build instrumentation SaaS.",
      facts: [{ label: "Founded", value: "2013" }],
      links: [{ label: "Careers page", url: "https://example.com/recruit" }],
    });
    expect(fragment.facts).toHaveLength(1);
  });

  it("accepts the empty fragment (a source that said nothing usable)", () => {
    expect(companyImportFragmentSchema.parse({})).toEqual({});
  });

  it("rejects fragment facts carrying a source (attribution lives on the row)", () => {
    expect(
      companyImportFragmentSchema.safeParse({
        facts: [{ label: "Founded", value: "2013", source: "Company website" }],
      }).success,
    ).toBe(false);
  });

  it("rejects blank values, empty arrays, and unknown keys", () => {
    expect(companyImportFragmentSchema.safeParse({ intro: "  " }).success).toBe(false);
    expect(companyImportFragmentSchema.safeParse({ facts: [] }).success).toBe(false);
    expect(
      companyImportFragmentSchema.safeParse({ links: [{ label: "x", url: "y" }] }).success,
    ).toBe(false);
    expect(companyImportFragmentSchema.safeParse({ description: "job face" }).success).toBe(false);
  });
});

describe("jobImportFragmentSchema", () => {
  it("accepts description + the two skill lanes", () => {
    const fragment = jobImportFragmentSchema.parse({
      description: "### Business and product\nWe simplify month-end closing.",
      skillsRequired: ["Experience closing monthly accounts independently"],
      skillsPreferred: ["SaaS administration experience"],
    });
    expect(fragment.skillsRequired).toHaveLength(1);
  });

  it("rejects blank skills, empty lanes, and company-face keys", () => {
    expect(jobImportFragmentSchema.safeParse({ skillsRequired: [" "] }).success).toBe(false);
    expect(jobImportFragmentSchema.safeParse({ skillsRequired: [] }).success).toBe(false);
    expect(jobImportFragmentSchema.safeParse({ intro: "company face" }).success).toBe(false);
  });

  it("accepts the four brief candidates + openQuestions", () => {
    const fragment = jobImportFragmentSchema.parse({
      meetCriteria: "Always meet applicants who handled monthly closing independently",
      declineCriteria: "Decline applicants without approval workflow experience",
      salaryLatitude: "Up to 500,000 yen above the limit for immediate contributors",
      talkingPoints: "Brought audit work in house",
      openQuestions: [
        "How often can I work remotely?",
        "Conflicting start date preferences across materials",
      ],
    });
    expect(fragment.openQuestions).toHaveLength(2);
  });

  it("rejects the retired fifth-field key — extraction never grows the brief vocabulary", () => {
    // Assembled so the repo-wide retired-vocab sweep never matches this pin's literal.
    const retiredKey = "conversation" + "Guidance";
    expect(jobImportFragmentSchema.safeParse({ [retiredKey]: "Wording instruction" }).success).toBe(
      false,
    );
  });

  it("bounds brief candidates at 2,000 and questions at 300 chars / 10 items", () => {
    expect(jobImportFragmentSchema.safeParse({ meetCriteria: "€".repeat(2_000) }).success).toBe(
      true,
    );
    expect(jobImportFragmentSchema.safeParse({ meetCriteria: "a".repeat(2_001) }).success).toBe(
      false,
    );
    expect(jobImportFragmentSchema.safeParse({ openQuestions: ["a".repeat(301)] }).success).toBe(
      false,
    );
    expect(
      jobImportFragmentSchema.safeParse({
        openQuestions: Array.from({ length: 11 }, (_, i) => `Question ${String(i)}`),
      }).success,
    ).toBe(false);
  });
});

describe("employerImportDraftSchema", () => {
  it("carries either face's fragment plus the consumption record", () => {
    const draft = employerImportDraftSchema.parse({
      fragment: { description: "### About our team\nThree people." },
      resolved: { description: "applied" },
    });
    expect(draft.resolved.description).toBe("applied");
    expect(
      employerImportDraftSchema.safeParse({
        fragment: {},
        resolved: { intro: "undone" },
      }).success,
    ).toBe(false);
  });
});

describe("the closed entry-key vocabulary", () => {
  it("keys facts by the identity-normalized label", () => {
    expect(companyFactEntryKey("Founded")).toBe("fact:founded");
    // Identity normalization applies NFKC, trim, case-fold, and whitespace collapse.
    expect(companyFactEntryKey(" Ｆｏｕｎｄｅｄ  Year ")).toBe("fact:founded year");
  });

  it("keys links by the exact URL and fixes the job-face keys", () => {
    expect(companyLinkEntryKey("https://example.com/A")).toBe("link:https://example.com/A");
    expect(COMPANY_IMPORT_INTRO_KEY).toBe("intro");
    expect(JOB_IMPORT_ENTRY_KEYS).toEqual({
      description: "description",
      skillsRequired: "skills:required",
      skillsPreferred: "skills:preferred",
    });
    expect(JOB_BRIEF_IMPORT_ENTRY_KEYS).toEqual({
      meetCriteria: "brief:meetCriteria",
      declineCriteria: "brief:declineCriteria",
      salaryLatitude: "brief:salaryLatitude",
      talkingPoints: "brief:talkingPoints",
    });
  });

  it("keys open questions by identity-normalized text", () => {
    expect(jobImportQuestionEntryKey(" How often can I work remotely? ")).toBe(
      "question:how often can i work remotely?",
    );
    expect(jobImportQuestionEntryKey("Ｒｅｍｏｔｅ  OK?")).toBe("question:remote ok?");
  });
});

// The schema and the fragment validator must accept the same maximum length.

/** A minimal fragment record carrying one ruled string of the given length at the rule's path. */
function fragmentAt(path: ReadonlyArray<string>, length: number): Record<string, unknown> {
  const text = "a".repeat(length);
  const [head, second, third] = path;
  if (second === undefined) return { [String(head)]: text };
  // Every employer-import array is top-level: ["facts","*","label"] or ["skillsRequired","*"].
  if (third === undefined) return { [String(head)]: [text] };
  const entry: Record<string, string> = { label: "l", value: "v" };
  if (head === "links") {
    delete entry.value;
    entry.url = "https://example.com";
  }
  entry[third] = text;
  return { [String(head)]: [entry] };
}

const FACES = [
  {
    face: "job",
    schema: jobImportFragmentSchema,
    rules: JOB_IMPORT_STRING_LIMITS,
    paths: [
      "description",
      "skillsRequired.*",
      "skillsPreferred.*",
      "meetCriteria",
      "declineCriteria",
      "salaryLatitude",
      "talkingPoints",
      "openQuestions.*",
    ],
  },
  {
    face: "company",
    schema: companyImportFragmentSchema,
    rules: COMPANY_IMPORT_STRING_LIMITS,
    paths: ["intro", "facts.*.label", "facts.*.value", "links.*.label"],
  },
] as const;

describe.each(FACES)("$face-face string-limit table", ({ schema, rules, paths }) => {
  it("covers exactly the expected ruled paths (a vanished rule is red here, not silent)", () => {
    expect(rules.map((rule) => rule.path.join("."))).toEqual(paths);
  });

  it.each(rules.map((rule) => [rule.path.join("."), rule] as const))(
    "pins %s: max passes schema and table, max+1 fails both",
    (_name, rule) => {
      const atMax = fragmentAt(rule.path, rule.max);
      expect(schema.safeParse(atMax).success).toBe(true);
      expect(stringLimitViolations(atMax, rules)).toEqual([]);

      const overMax = fragmentAt(rule.path, rule.max + 1);
      expect(schema.safeParse(overMax).success).toBe(false);
      const violations = stringLimitViolations(overMax, rules);
      expect(violations).toHaveLength(1);
      expect(violations[0]?.max).toBe(rule.max);
    },
  );
});

/** A fragment with `count` entries in the given top-level array field. */
function arrayFragmentAt(field: string, count: number): Record<string, unknown> {
  if (field === "facts") {
    return { facts: Array.from({ length: count }, (_, i) => ({ label: `l${i}`, value: "v" })) };
  }
  if (field === "links") {
    return {
      links: Array.from({ length: count }, (_, i) => ({
        label: `l${i}`,
        url: `https://example.com/${i}`,
      })),
    };
  }
  return { [field]: Array.from({ length: count }, (_, i) => `entry ${i}`) };
}

describe.each([
  { face: "job", schema: jobImportFragmentSchema, limits: JOB_IMPORT_ARRAY_LIMITS },
  { face: "company", schema: companyImportFragmentSchema, limits: COMPANY_IMPORT_ARRAY_LIMITS },
] as const)("$face-face array-limit table", ({ schema, limits }) => {
  it("rules a non-empty field set (an emptied table is red, not vacuously green)", () => {
    expect(Object.keys(limits).length).toBeGreaterThan(0);
  });

  it.each(Object.entries(limits))(
    "pins %s: max items pass the schema, max+1 fail it",
    (field, max) => {
      expect(schema.safeParse(arrayFragmentAt(field, max)).success).toBe(true);
      expect(schema.safeParse(arrayFragmentAt(field, max + 1)).success).toBe(false);
    },
  );
});
