import {
  awardSchema,
  candidateBasicsSchema,
  candidateProfileSectionsSchema,
  certificateSchema,
  educationEntrySchema,
  ENTRY_SECTION_FIELDS,
  type EntrySection,
  languageSkillSchema,
  projectSchema,
  publicationSchema,
  skillSchema,
  volunteerEntrySchema,
  workEntrySchema,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { isRequiredProfileField, PROFILE_REQUIRED_FIELD_KEYS } from "./profile-required-fields";

/**
 * The derivation must mirror the contract: a listed key's absence fails the
 * schema parse, and every non-listed exposed key parses while absent.
 */

const ENTRY_SCHEMAS = {
  work: workEntrySchema,
  education: educationEntrySchema,
  skills: skillSchema,
  languages: languageSkillSchema,
  certificates: certificateSchema,
  awards: awardSchema,
  publications: publicationSchema,
  projects: projectSchema,
  volunteer: volunteerEntrySchema,
} as const;

/** Minimal valid entry per section: required keys only (optionals absent). */
const MINIMAL_ENTRIES: Record<EntrySection, Record<string, unknown>> = {
  work: { name: "ACME Ltd.", position: "Engineer" },
  education: { institution: "University of Tokyo" },
  skills: { name: "TypeScript" },
  languages: { language: "ja" },
  certificates: { name: "Applied IT" },
  awards: { title: "President Award" },
  publications: { name: "Scaling payment infrastructure" },
  projects: { name: "matchwire" },
  volunteer: { organization: "Code for Japan" },
};

describe("PROFILE_REQUIRED_FIELD_KEYS", () => {
  it("every listed key is rejected by its schema when absent", () => {
    for (const section of Object.keys(ENTRY_SCHEMAS) as EntrySection[]) {
      for (const key of PROFILE_REQUIRED_FIELD_KEYS[section]) {
        const { [key]: _omitted, ...withoutKey } = MINIMAL_ENTRIES[section];
        expect(
          ENTRY_SCHEMAS[section].safeParse(withoutKey).success,
          `${section}.${key} should be required`,
        ).toBe(false);
      }
    }
    expect(candidateBasicsSchema.safeParse({}).success).toBe(true);
  });

  it("basics.name carries no required legend: the sections schema accepts a nameless basics, so the vocabulary lists only document-required keys", () => {
    // The stored-name rule (a basics write cannot drop a STORED name) lives
    // in the save choke and depends on the stored document, not on the
    // field — a "required" legend would claim a refusal the schema does not
    // make for a person who has no name yet.
    expect(PROFILE_REQUIRED_FIELD_KEYS.basics).toEqual([]);
    expect(isRequiredProfileField("basics", "name")).toBe(false);
    expect(candidateProfileSectionsSchema.safeParse({ basics: {} }).success).toBe(true);
    expect(
      candidateProfileSectionsSchema.safeParse({ basics: { name: "Hana Smith" } }).success,
    ).toBe(true);
  });

  it("every non-listed exposed key is accepted while absent", () => {
    for (const section of Object.keys(ENTRY_SCHEMAS) as EntrySection[]) {
      // The minimal entries omit every optional exposed key already.
      const optional = ENTRY_SECTION_FIELDS[section].filter(
        (key) => !PROFILE_REQUIRED_FIELD_KEYS[section].includes(key),
      );
      for (const key of optional) {
        expect(MINIMAL_ENTRIES[section]).not.toHaveProperty(key);
      }
      expect(
        ENTRY_SCHEMAS[section].safeParse(MINIMAL_ENTRIES[section]).success,
        `${section} minimal entry should parse`,
      ).toBe(true);
    }
    expect(candidateBasicsSchema.safeParse({ name: "Hana Smith" }).success).toBe(true);
  });

  it("isRequiredProfileField answers per section and key", () => {
    expect(isRequiredProfileField("basics", "email")).toBe(false);
    expect(isRequiredProfileField("work", "position")).toBe(true);
    expect(isRequiredProfileField("work", "department")).toBe(false);
    // current is exposed but optional — the checkbox never carries a marker.
    expect(isRequiredProfileField("work", "current")).toBe(false);
    expect(isRequiredProfileField("education", "current")).toBe(false);
  });
});
