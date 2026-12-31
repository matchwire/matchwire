import { describe, expect, it } from "vitest";
import { candidateProfileSchema } from "./candidate";
import {
  type ArrayEntry,
  duplicateEntryKey,
  IMPORT_ARRAY_SECTIONS,
  type ImportArraySection,
} from "./candidate-merge";
import { CANDIDATE_PROFILE_VERSION } from "./version";

/** The keys of a section's entries, after the profile schema has parsed them. */
function keysOf<K extends ImportArraySection>(section: K, entries: object[]): string[] {
  const profile = candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Taro Current" },
    [section]: entries,
  });
  return (profile[section] as ArrayEntry<K>[]).map((entry) => duplicateEntryKey(section, entry));
}

/**
 * One fixture per section: `sameKey` differs from `existing` only outside the
 * key; `fresh` is another entry.
 */
const DEDUP_CASES: Record<
  ImportArraySection,
  { existing: object; sameKey: object; fresh: object }
> = {
  work: {
    existing: { name: "ACME Ltd.", position: "Engineer", startDate: "2019-04" },
    sameKey: {
      name: "ACME Ltd.",
      position: "Engineer",
      startDate: "2019-04",
      summary: "file says otherwise",
    },
    fresh: { name: "Beta LLC", position: "PM" },
  },
  education: {
    existing: {
      institution: "University of Tokyo",
      area: "CS",
      studyType: "Bachelor",
      startDate: "2015",
    },
    sameKey: {
      institution: "University of Tokyo",
      area: "CS",
      studyType: "Bachelor",
      startDate: "2015",
      score: "3.9/4.0",
    },
    fresh: { institution: "Kyoto University" },
  },
  skills: {
    existing: { name: "TypeScript", proficiency: { scale: "mw7", level: 5 } },
    sameKey: { name: "TypeScript", keywords: ["Node.js"] },
    fresh: { name: "Go" },
  },
  languages: {
    existing: { language: "ja", fluency: "fluent" },
    sameKey: { language: "ja", fluency: "business" },
    fresh: { language: "en" },
  },
  certificates: {
    existing: { name: "Applied IT", issuer: "IPA", date: "2020-10" },
    sameKey: { name: "Applied IT", issuer: "IPA", date: "2020-10", credentialId: "AP-123" },
    fresh: { name: "AWS SAA" },
  },
  awards: {
    existing: { title: "President Award", awarder: "ACME", date: "2022" },
    sameKey: { title: "President Award", awarder: "ACME", date: "2022", summary: "for shipping" },
    fresh: { title: "MVP" },
  },
  publications: {
    existing: {
      name: "Practical payment infrastructure",
      publisher: "Technical Publishing",
      releaseDate: "2021",
    },
    sameKey: {
      name: "Practical payment infrastructure",
      publisher: "Technical Publishing",
      releaseDate: "2021",
      summary: "2nd edition notes",
    },
    fresh: { name: "Introduction to load testing" },
  },
  projects: {
    existing: { name: "matchwire", startDate: "2023" },
    sameKey: { name: "matchwire", startDate: "2023", description: "different blurb" },
    fresh: { name: "Internal authentication overhaul" },
  },
  volunteer: {
    existing: { organization: "Code for Japan", position: "Organizer", startDate: "2021" },
    sameKey: {
      organization: "Code for Japan",
      position: "Organizer",
      startDate: "2021",
      summary: "different summary",
    },
    fresh: { organization: "Other Org" },
  },
  interests: {
    existing: { name: "Distributed systems", keywords: ["Raft"] },
    sameKey: { name: "Distributed systems", keywords: ["Paxos"] },
    fresh: { name: "Generative AI" },
  },
};

describe("duplicateEntryKey", () => {
  for (const section of IMPORT_ARRAY_SECTIONS) {
    it(`${section}: a changed non-key field keeps the key, a new entry has another key`, () => {
      const { existing, sameKey, fresh } = DEDUP_CASES[section];
      const [existingKey, sameKeyKey, freshKey] = keysOf(section, [existing, sameKey, fresh]);
      expect(sameKeyKey).toBe(existingKey);
      expect(freshKey).not.toBe(existingKey);
    });
  }

  it("keeps the case of a skill: TypeScript and typescript are two entries", () => {
    const [upper, lower] = keysOf("skills", [{ name: "TypeScript" }, { name: "typescript" }]);
    expect(lower).not.toBe(upper);
  });
});
