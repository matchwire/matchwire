import { readFileSync } from "node:fs";
import Ajv from "ajv";
import addFormats from "ajv-formats";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { type CandidateProfile, candidateProfileSchema } from "../candidate";
import { CANDIDATE_EDUCATION_LEVELS } from "../education-catalog";
import { jpExtensionFields } from "../extension-namespace";
import { LANGUAGE_CODES, LANGUAGE_FLUENCY_LEVELS } from "../language-catalog";
import { withOccupationNumbersOnly } from "../occupation";
import { CANDIDATE_PROFILE_VERSION } from "../version";
import { fromJsonResume, toJsonResume } from "./json-resume";

// ---------------------------------------------------------------------------
// Test-time oracle: the vendored, pinned JSON Resume schema (draft-07).
// ---------------------------------------------------------------------------

const vendoredSchema = JSON.parse(
  readFileSync(new URL("../vendor/jsonresume-schema-1.2.1.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
const validateJsonResume = ajv.compile(vendoredSchema);

describe("fromJsonResume", () => {
  const realisticResume = {
    basics: {
      name: "Hana Smith",
      label: "Backend Engineer",
      email: "hanako@example.com",
      summary: "10 years building payment systems.",
      url: "https://hanako.example.com",
      location: { countryCode: "JP", region: "JP-13" },
      profiles: [{ network: "GitHub", username: "hanako", url: "https://github.com/hanako" }],
    },
    work: [
      {
        name: "ACME Ltd.",
        position: "Senior Engineer",
        url: "https://acme.example.com",
        startDate: "2019-04",
        summary: "Led the billing platform team.",
        highlights: ["Cut settlement latency by 40%"],
        x_matchwire: {
          department: "Payments Platform Team",
          team: "Billing Infrastructure Team",
          employmentType: "FULL_TIME",
          workplaceType: "hybrid",
          location: "JP-13",
          sideJob: false,
        },
      },
    ],
    volunteer: [
      {
        organization: "Code for Japan",
        position: "Organizer",
        url: "https://www.code4japan.org/",
        startDate: "2021-04",
        summary: "Ran civic-tech hackathons.",
        highlights: ["Hosted 10 events"],
      },
    ],
    education: [
      {
        institution: "University of Tokyo",
        url: "https://www.u-tokyo.ac.jp/",
        area: "Computer Science",
        studyType: "Bachelor",
        startDate: "2011-04",
        endDate: "2015-03",
        score: "3.7/4.0",
        courses: ["Distributed Systems"],
      },
    ],
    skills: [{ name: "TypeScript", keywords: ["Node.js"] }],
    certificates: [
      { name: "Applied IT", date: "2016-10", issuer: "IPA", url: "https://www.ipa.go.jp/" },
    ],
    awards: [{ title: "President Award", date: "2022", awarder: "ACME Ltd." }],
    publications: [
      {
        name: "Scaling payment infrastructure",
        publisher: "Technical Publishing",
        releaseDate: "2023-06",
        url: "https://gihyo.example.com/scaling-payments",
        summary: "Case study of the billing platform rebuild.",
      },
    ],
    projects: [
      {
        name: "matchwire",
        description: "AI-to-AI job matching platform.",
        highlights: ["Designed the canonical profile contract"],
        keywords: ["TypeScript", "Zod"],
        startDate: "2024-01",
        url: "https://github.com/example/matchwire",
        roles: ["Maintainer"],
        entity: "ACME Ltd.",
        type: "application",
      },
    ],
    interests: [{ name: "Distributed systems", keywords: ["Raft", "CRDT"] }],
    x_matchwire: {
      desiredSalary: { currency: "JPY", min: 8_000_000, max: 12_000_000, unit: "YEAR" },
      currentSalary: { currency: "JPY", amount: 9_000_000 },
      mobility: "open_to_move",
      languages: [{ language: "en", cefr: "B2" }],
      desiredLocations: ["JP-13"],
      desiredOccupations: [
        { id: "c40a2919-48a9-40ea-b506-1f34f693496d", name: "Site Reliability Engineer" },
        { id: "00000000-0000-4000-8000-000000000002", name: "IT Generalist" },
      ],
      desiredOfficeFrequency: { min: "office_monthly", max: "office_3_4_days" },
      desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"],
      desiredSalaries: [
        { currency: "JPY", min: 8_000_000, unit: "YEAR" },
        { currency: "USD", min: 90_000, max: 140_000, unit: "YEAR" },
      ],
    },
  };

  it("maps a realistic JSON Resume (standard fields + x_matchwire block) to the canonical profile", () => {
    expect(fromJsonResume(realisticResume)).toEqual({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: {
        name: "Hana Smith",
        label: "Backend Engineer",
        summary: "10 years building payment systems.",
        url: "https://hanako.example.com",
        location: { countryCode: "JP", region: "JP-13" },
        profiles: [{ network: "GitHub", username: "hanako", url: "https://github.com/hanako" }],
      },
      work: [
        {
          name: "ACME Ltd.",
          position: "Senior Engineer",
          department: "Payments Platform Team",
          team: "Billing Infrastructure Team",
          startDate: "2019-04",
          summary: "Led the billing platform team.",
          highlights: ["Cut settlement latency by 40%"],
          employmentType: "FULL_TIME",
          workplaceType: "hybrid",
          location: "JP-13",
          sideJob: false,
          url: "https://acme.example.com",
          provenance: "provided",
        },
      ],
      education: [
        {
          institution: "University of Tokyo",
          area: "Computer Science",
          studyType: "Bachelor",
          startDate: "2011-04",
          endDate: "2015-03",
          score: "3.7/4.0",
          courses: ["Distributed Systems"],
          url: "https://www.u-tokyo.ac.jp/",
          provenance: "provided",
        },
      ],
      skills: [{ name: "TypeScript", keywords: ["Node.js"], provenance: "provided" }],
      languages: [{ language: "en", fluency: "business", provenance: "provided" }],
      certificates: [
        {
          name: "Applied IT",
          date: "2016-10",
          issuer: "IPA",
          url: "https://www.ipa.go.jp/",
          provenance: "provided",
        },
      ],
      awards: [
        { title: "President Award", date: "2022", awarder: "ACME Ltd.", provenance: "provided" },
      ],
      publications: [
        {
          name: "Scaling payment infrastructure",
          publisher: "Technical Publishing",
          releaseDate: "2023-06",
          url: "https://gihyo.example.com/scaling-payments",
          summary: "Case study of the billing platform rebuild.",
          provenance: "provided",
        },
      ],
      projects: [
        {
          name: "matchwire",
          description: "AI-to-AI job matching platform.",
          highlights: ["Designed the canonical profile contract"],
          keywords: ["TypeScript", "Zod"],
          startDate: "2024-01",
          url: "https://github.com/example/matchwire",
          roles: ["Maintainer"],
          entity: "ACME Ltd.",
          type: "application",
          provenance: "provided",
        },
      ],
      volunteer: [
        {
          organization: "Code for Japan",
          position: "Organizer",
          url: "https://www.code4japan.org/",
          startDate: "2021-04",
          summary: "Ran civic-tech hackathons.",
          highlights: ["Hosted 10 events"],
          provenance: "provided",
        },
      ],
      interests: [
        { name: "Distributed systems", keywords: ["Raft", "CRDT"], provenance: "provided" },
      ],
      currentSalary: { currency: "JPY", amount: 9_000_000, provenance: "provided" },
      mobility: "open_to_move",
      desiredLocations: ["JP-13"],
      desiredOccupations: [
        { id: "c40a2919-48a9-40ea-b506-1f34f693496d", name: "Site Reliability Engineer" },
        { id: "00000000-0000-4000-8000-000000000002", name: "IT Generalist" },
      ],
      desiredOfficeFrequency: { min: "office_monthly", max: "office_3_4_days" },
      desiredEmploymentTypes: ["FULL_TIME", "CONTRACTOR"],
      desiredSalaries: [
        { currency: "JPY", min: 8_000_000, unit: "YEAR" },
        { currency: "USD", min: 90_000, max: 140_000, unit: "YEAR" },
      ],
    } satisfies CandidateProfile);
  });

  it("drops deliberately unadopted fields without failing the documented-lossy import", () => {
    const withUnknowns = {
      ...realisticResume,
      references: [{ name: "Referee", reference: "A glowing reference." }],
      meta: { theme: "flat", version: "v1.0.0" },
      basics: {
        ...realisticResume.basics,
        phone: "090-0000-0000",
        image: "https://example.com/x.png",
        location: {
          ...realisticResume.basics.location,
          address: "1-2-3 Nishi-Shinjuku",
          city: "Shinjuku",
          postalCode: "160-0023",
        },
      },
      work: [
        {
          ...realisticResume.work[0],
          description: "Social Media Company",
          location: "Menlo Park, CA",
        },
      ],
      skills: [{ name: "TypeScript", level: "Master", keywords: ["Node.js"] }],
    };
    const profile = fromJsonResume(withUnknowns);
    expect(profile.basics).toEqual({
      name: realisticResume.basics.name,
      label: realisticResume.basics.label,
      summary: realisticResume.basics.summary,
      url: realisticResume.basics.url,
      location: realisticResume.basics.location,
      profiles: realisticResume.basics.profiles,
    });
    expect(profile.skills).toEqual([
      { name: "TypeScript", keywords: ["Node.js"], provenance: "provided" },
    ]);
    expect(JSON.stringify(profile)).not.toContain("Referee");
    expect(JSON.stringify(profile)).not.toContain("flat");
    expect(JSON.stringify(profile)).not.toContain("Master");
    expect(JSON.stringify(profile)).not.toContain("090-0000-0000");
    expect(JSON.stringify(profile)).not.toContain("https://example.com/x.png");
    expect(JSON.stringify(profile)).not.toContain("Shinjuku");
    expect(JSON.stringify(profile)).not.toContain("Social Media Company");
    expect(JSON.stringify(profile)).not.toContain("Menlo Park");
    // ...and the strict canonical schema agrees nothing leaked through.
    expect(candidateProfileSchema.safeParse(profile).success).toBe(true);
  });

  it("drops entries missing the canonical minimum (institution / name / title / network)", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev", profiles: [{ username: "no-network" }] },
      education: [{ area: "CS" }, { institution: "Univ" }],
      certificates: [{ issuer: "IPA" }],
      awards: [{ awarder: "ACME" }],
    });
    expect(profile.basics.profiles).toEqual([]);
    expect(profile.education).toEqual([{ institution: "Univ", provenance: "provided" }]);
    expect(profile.certificates).toEqual([]);
    expect(profile.awards).toEqual([]);
  });

  it("drops optional-section entries missing the canonical minimum while siblings import", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      publications: [{ publisher: "Technical Publishing" }, { name: "A paper" }],
      projects: [{ description: "An app" }, { name: "matchwire" }],
      volunteer: [{ position: "Organizer" }, { organization: "Code for Japan" }],
      interests: [{ keywords: ["Raft"] }, { name: "Distributed systems" }],
    });
    expect(profile.publications).toEqual([{ name: "A paper", provenance: "provided" }]);
    expect(profile.projects).toEqual([{ name: "matchwire", provenance: "provided" }]);
    expect(profile.volunteer).toEqual([{ organization: "Code for Japan", provenance: "provided" }]);
    expect(profile.interests).toEqual([{ name: "Distributed systems", provenance: "provided" }]);
  });

  it('rejects the whole import when publication releaseDate is the invalid value "Present"', () => {
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        publications: [{ name: "A paper", releaseDate: "Present" }],
      }),
    ).toThrow(ZodError);
  });

  it("throws ZodError on a non-URL value in an optional section", () => {
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        projects: [{ name: "matchwire", url: "example dot com" }],
      }),
    ).toThrow(ZodError);
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        volunteer: [{ organization: "NPO", url: "npo" }],
      }),
    ).toThrow(ZodError);
  });

  it("rejects whitespace-only minimum keys because present-but-blank is not absent", () => {
    expect(() =>
      fromJsonResume({ basics: { name: "Dev" }, publications: [{ name: "   " }] }),
    ).toThrow(ZodError);
    expect(() =>
      fromJsonResume({ basics: { name: "Dev" }, volunteer: [{ organization: "   " }] }),
    ).toThrow(ZodError);
    expect(() => fromJsonResume({ basics: { name: "Dev" }, interests: [{ name: "" }] })).toThrow(
      ZodError,
    );
  });

  it("imports work.url and education.url from standard slots and rejects non-URL values", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      work: [{ name: "ACME", position: "Engineer", url: "https://acme.example.com" }],
      education: [{ institution: "Univ", url: "https://univ.example.com" }],
    });
    expect(profile.work?.[0]?.url).toBe("https://acme.example.com");
    expect(profile.education?.[0]?.url).toBe("https://univ.example.com");
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        work: [{ name: "ACME", position: "Engineer", url: "not a url" }],
      }),
    ).toThrow(ZodError);
  });

  it("reads optional-section provenance from the entry's x_matchwire", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      publications: [{ name: "A paper", x_matchwire: { provenance: "observed" } }],
      interests: [{ name: "OSS", x_matchwire: { provenance: "inferred" } }],
    });
    expect(profile.publications?.[0]?.provenance).toBe("observed");
    expect(profile.interests?.[0]?.provenance).toBe("inferred");
  });

  it("throws on a malformed (non-object) document", () => {
    expect(() => fromJsonResume("not an object")).toThrow();
    expect(() => fromJsonResume(null)).toThrow();
    expect(() => fromJsonResume([1, 2, 3])).toThrow();
  });

  it("throws when x_matchwire.employmentType is invalid (namespace fields are ours)", () => {
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        work: [
          { name: "ACME", position: "Engineer", x_matchwire: { employmentType: "Full-time" } },
        ],
      }),
    ).toThrow();
  });

  describe("x_matchwire.desiredOccupations — the reference { id, name? }; a name riding along is accepted", () => {
    const SRE_ID = "00000000-0000-4000-8000-000000000001";
    const OPS_ID = "00000000-0000-4000-8000-000000000002";
    const uuidOf = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
    const importWith = (desiredOccupations: unknown) =>
      fromJsonResume({ basics: { name: "Dev" }, x_matchwire: { desiredOccupations } });

    it("imports { id, name } references in stated order, and the empty list", () => {
      expect(
        importWith([
          { id: SRE_ID, name: "SRE" },
          { id: OPS_ID, name: "IT Operations" },
        ]).desiredOccupations,
      ).toEqual([
        { id: SRE_ID, name: "SRE" },
        { id: OPS_ID, name: "IT Operations" },
      ]);
      expect(importWith([]).desiredOccupations).toEqual([]);
    });

    it("takes a reference with or without name, and a stripped document round-trips export → import as { id }", () => {
      expect(importWith([{ id: SRE_ID }]).desiredOccupations).toEqual([{ id: SRE_ID }]);
      const stripped = importWith([{ id: SRE_ID }, { id: OPS_ID }]);
      const exported = toJsonResume(stripped);
      expect(exported.x_matchwire?.desiredOccupations).toEqual([{ id: SRE_ID }, { id: OPS_ID }]);
      expect(fromJsonResume(exported).desiredOccupations).toEqual(stripped.desiredOccupations);
    });

    it("a filled document exports its names, and the round-trip returns to the stored document through the strip", () => {
      const stored = importWith([{ id: SRE_ID }, { id: OPS_ID }]);
      const filled = {
        ...stored,
        desiredOccupations: [
          { id: SRE_ID, name: "Site Reliability Engineer" },
          { id: OPS_ID, name: "Information Systems" },
        ],
      };
      const exported = toJsonResume(filled);
      expect(exported.x_matchwire?.desiredOccupations).toEqual([
        { id: SRE_ID, name: "Site Reliability Engineer" },
        { id: OPS_ID, name: "Information Systems" },
      ]);
      expect(withOccupationNumbersOnly(fromJsonResume(exported))).toEqual(stored);
    });

    it("rejects the retired two-state shape, provenance, a non-uuid id and an empty name", () => {
      for (const bad of [
        { kind: "canonical", uri: "http://data.europa.eu/esco/occupation/c40a2919", label: "SRE" },
        { kind: "verbatim", text: "SRE" },
        { id: SRE_ID, name: "SRE", provenance: "manual" },
        { id: "not-a-uuid", name: "SRE" },
        { id: SRE_ID, name: "" },
        { id: SRE_ID, name: "  " },
      ]) {
        expect(() => importWith([bad]), JSON.stringify(bad)).toThrow(ZodError);
      }
    });

    it("rejects the same number twice and the 21st element (the shared list rules)", () => {
      expect(() =>
        importWith([
          { id: SRE_ID, name: "SRE" },
          { id: SRE_ID, name: "Alternative spelling" },
        ]),
      ).toThrow(ZodError);
      const twenty = Array.from({ length: 20 }, (_, i) => ({
        id: uuidOf(i + 1),
        name: `Role ${i}`,
      }));
      expect(importWith(twenty).desiredOccupations).toHaveLength(20);
      expect(() => importWith([...twenty, { id: uuidOf(21), name: "Role20" }])).toThrow(ZodError);
    });
  });

  it('rejects the whole import when work endDate is the invalid value "Present"', () => {
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        work: [{ name: "ACME", position: "Engineer", startDate: "2019-04", endDate: "Present" }],
      }),
    ).toThrow(ZodError);
  });

  it("ignores valid, malformed, and non-string basics.email values", () => {
    for (const email of ["dev@example.com", "not-an-email", 42, { address: "hidden" }]) {
      expect(fromJsonResume({ basics: { name: "Dev", email } }).basics).toEqual({ name: "Dev" });
    }
  });

  it("upcasts a v1 matchwire extension while dropping its profile email", () => {
    expect(
      fromJsonResume({
        basics: { name: "Dev", email: "legacy@example.com" },
        x_matchwire: { schemaVersion: "1.12.0", mobility: "open_to_move" },
      }),
    ).toEqual({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Dev" },
      mobility: "open_to_move",
    });
  });

  describe("the old-major upcaster (v1 / v2 / v3 documents, ADR-0065 D5)", () => {
    const upcast = (extension: Record<string, unknown>) =>
      fromJsonResume({ basics: { name: "Dev" }, x_matchwire: extension });

    it("raises a v1, v2 or v3 document to 4.0.0 and keeps a 4.x document's own version", () => {
      expect(upcast({ schemaVersion: "1.12.0" }).schemaVersion).toBe("4.0.0");
      expect(upcast({ schemaVersion: "2.6.0" }).schemaVersion).toBe("4.0.0");
      expect(upcast({ schemaVersion: "3.2.0" }).schemaVersion).toBe("4.0.0");
      expect(upcast({ schemaVersion: "4.2.0" }).schemaVersion).toBe("4.2.0");
      expect(upcast({}).schemaVersion).toBe("4.0.0");
      expect(() => upcast({ schemaVersion: "5.0.0" })).toThrow(ZodError);
    });

    it("a v3 document keeps every surviving field — only the version is raised", () => {
      const raised = upcast({
        schemaVersion: "3.2.0",
        mobility: "open_to_move",
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
      });
      expect(raised).toEqual({
        schemaVersion: "4.0.0",
        basics: { name: "Dev" },
        mobility: "open_to_move",
        desiredLocations: ["JP-13"],
        desiredSalaries: [{ currency: "JPY", min: 6_000_000, unit: "YEAR" }],
      });
    });

    it("does NOT upcast a v3 two-state occupation entry — resolving a word to a row needs the database", () => {
      expect(() =>
        upcast({
          schemaVersion: "3.2.0",
          desiredOccupations: [
            {
              kind: "canonical",
              uri: "http://data.europa.eu/esco/occupation/c40a2919",
              label: "SRE",
            },
          ],
        }),
      ).toThrow(ZodError);
      expect(() =>
        upcast({ schemaVersion: "3.2.0", desiredOccupations: [{ kind: "verbatim", text: "SRE" }] }),
      ).toThrow(ZodError);
    });

    it("folds the retired single desiredSalary onto one row: YEAR verbatim, MONTH ×12, HOUR / min-less → no rows", () => {
      expect(
        upcast({
          schemaVersion: "2.5.0",
          desiredSalary: { currency: "JPY", min: 8_000_000, max: 12_000_000, unit: "YEAR" },
        }).desiredSalaries,
      ).toEqual([{ currency: "JPY", min: 8_000_000, max: 12_000_000, unit: "YEAR" }]);
      expect(
        upcast({ schemaVersion: "1.11.0", desiredSalary: { min: 500_000, unit: "MONTH" } })
          .desiredSalaries,
      ).toEqual([{ currency: "JPY", min: 6_000_000, unit: "YEAR" }]);
      const hourly = upcast({ desiredSalary: { currency: "JPY", min: 3_000, unit: "HOUR" } });
      expect("desiredSalaries" in hourly).toBe(false);
      const maxOnly = upcast({ desiredSalary: { currency: "JPY", max: 8_000_000 } });
      expect("desiredSalaries" in maxOnly).toBe(false);
      // The retired key never survives to the strict document.
      expect("desiredSalary" in hourly).toBe(false);
    });

    it("lets desiredSalaries win over a co-present retired desiredSalary (the EMPTY list included)", () => {
      expect(
        upcast({
          desiredSalary: { currency: "JPY", min: 8_000_000 },
          desiredSalaries: [{ currency: "USD", min: 90_000 }],
        }).desiredSalaries,
      ).toEqual([{ currency: "USD", min: 90_000, unit: "YEAR" }]);
      expect(
        upcast({ desiredSalary: { currency: "JPY", min: 8_000_000 }, desiredSalaries: [] })
          .desiredSalaries,
      ).toEqual([]);
    });

    it("folds languages[].cefr / jlpt onto the highest projected fluency rung (an explicit fluency wins)", () => {
      expect(
        upcast({
          languages: [
            { language: "en", cefr: "B2" },
            { language: "ja", jlpt: "N1", provenance: "observed" },
            { language: "fr", cefr: "C2", jlpt: "N5" },
            { language: "de", fluency: "daily", cefr: "C2" },
          ],
        }).languages,
      ).toEqual([
        { language: "en", fluency: "business", provenance: "provided" },
        { language: "ja", fluency: "fluent", provenance: "observed" },
        { language: "fr", fluency: "fluent", provenance: "provided" },
        { language: "de", fluency: "daily", provenance: "provided" },
      ]);
    });

    it("moves a side-job mobility value onto sideJobDesire and folds the retired levels", () => {
      const open = upcast({ schemaVersion: "2.6.0", mobility: "open_to_side_job" });
      expect("mobility" in open).toBe(false);
      expect(open.sideJobDesire).toBe("open");
      const closed = upcast({ mobility: "not_open_to_side_job", sideJobDesire: "open" });
      expect("mobility" in closed).toBe(false);
      expect(closed.sideJobDesire).toBe("open");
      expect(upcast({ mobility: "ready_to_move" }).mobility).toBe("actively_looking");
      expect(upcast({ mobility: "open_to_info" }).mobility).toBe("not_looking");
      expect(() => upcast({ mobility: "very_eager" })).toThrow(ZodError);
    });
  });

  it("throws ZodError on a non-URL basics.url", () => {
    expect(() => fromJsonResume({ basics: { name: "Dev", url: "example dot com" } })).toThrow(
      ZodError,
    );
  });

  it("rejects whitespace-only work names because present-but-blank is not absent", () => {
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        work: [{ name: "   ", position: "Engineer" }],
      }),
    ).toThrow(ZodError);
  });

  it("drops a work entry missing position while siblings import", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      work: [{ name: "ACME" }, { name: "Globex", position: "Engineer" }],
    });
    expect(profile.work).toEqual([
      { name: "Globex", position: "Engineer", provenance: "provided" },
    ]);
  });

  it("drops standard free-text work locations without failing the documented-lossy import", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      work: [{ name: "ACME", position: "Engineer", location: "Menlo Park, CA" }],
    });
    expect(profile.work).toEqual([{ name: "ACME", position: "Engineer", provenance: "provided" }]);
    expect(JSON.stringify(profile)).not.toContain("Menlo Park");
  });

  it("adopts ISO codes from standard basics.location and drops free-text values", () => {
    const withLocation = (location: Record<string, unknown>) =>
      fromJsonResume({ basics: { name: "Dev", location } }).basics.location;
    expect(withLocation({ countryCode: "JP", region: "JP-13" })).toEqual({
      countryCode: "JP",
      region: "JP-13",
    });
    // Free-text region drops while the valid sibling countryCode survives.
    expect(withLocation({ countryCode: "JP", region: "Tokyo" })).toEqual({ countryCode: "JP" });
    // Free-text countryCode drops while the valid sibling region survives.
    expect(withLocation({ countryCode: "japan", region: "JP-13" })).toEqual({ region: "JP-13" });
    // Nothing adoptable → no location at all (never a present-but-empty object).
    expect(withLocation({ countryCode: "japan" })).toBeUndefined();
    expect(withLocation({ region: "Tokyo" })).toBeUndefined();
    expect(withLocation({ address: "1-2-3", city: "Shinjuku" })).toBeUndefined();
  });

  it("drops the whole basics.location when two valid codes contradict", () => {
    const imported = fromJsonResume({
      basics: { name: "Dev", location: { countryCode: "US", region: "JP-13" } },
    });
    expect(imported.basics.location).toBeUndefined();
  });

  it("prefers x_matchwire.languages over a contradictory standard section", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      languages: [{ language: "French", fluency: "Native" }],
      x_matchwire: { languages: [{ language: "en", fluency: "business" }] },
    });
    expect(profile.languages).toEqual([
      { language: "en", fluency: "business", provenance: "provided" },
    ]);
    expect(JSON.stringify(profile)).not.toContain("French");
  });

  it("applies language precedence by key so x_matchwire.languages [] beats a standard section", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      languages: [{ language: "French", fluency: "Native" }],
      x_matchwire: { languages: [] },
    });
    expect(profile.languages).toEqual([]);
    expect(JSON.stringify(profile)).not.toContain("French");
  });

  it("adopts language names from a standard-only section and drops free-text fluency", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      languages: [
        { language: "  English  ", fluency: "Fluent" },
        // Even a fluency that names a CEFR grade is never parsed back.
        { language: "ja", fluency: "CEFR B2" },
      ],
    });
    expect(profile.languages).toEqual([
      { language: "en", provenance: "provided" },
      { language: "ja", provenance: "provided" },
    ]);
    expect(JSON.stringify(profile)).not.toContain("Fluent");
    expect(JSON.stringify(profile)).not.toContain("B2");
  });

  it("drops standard language entries whose name is missing, empty, or outside the vocabulary", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      languages: [
        { fluency: "Fluent" },
        { language: "   " },
        { language: "Klingon" },
        { language: "en" },
      ],
    });
    expect(profile.languages).toEqual([{ language: "en", provenance: "provided" }]);
  });

  it("drops unknown standard-language keys without error", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      languages: [{ language: "en", fluency: "Fluent", level: 5, keywords: ["business"] }],
    });
    expect(profile.languages).toEqual([{ language: "en", provenance: "provided" }]);
    expect(JSON.stringify(profile)).not.toContain("business");
  });

  it("reads certificate expiresAt and credentialId from the entry's x_matchwire", () => {
    const profile = fromJsonResume({
      basics: { name: "Dev" },
      certificates: [
        {
          name: "AWS SAA",
          date: "2023-05",
          x_matchwire: { expiresAt: "2026-05-30", credentialId: "AWS-ASA-12345" },
        },
      ],
    });
    expect(profile.certificates).toEqual([
      {
        name: "AWS SAA",
        date: "2023-05",
        expiresAt: "2026-05-30",
        credentialId: "AWS-ASA-12345",
        provenance: "provided",
      },
    ]);
  });

  it("throws when x_matchwire expiresAt or credentialId values are invalid", () => {
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        certificates: [{ name: "AWS SAA", x_matchwire: { expiresAt: "2028/06" } }],
      }),
    ).toThrow();
    expect(() =>
      fromJsonResume({
        basics: { name: "Dev" },
        certificates: [{ name: "AWS SAA", x_matchwire: { credentialId: "   " } }],
      }),
    ).toThrow();
  });

  it("keeps skill names verbatim — commas/slashes survive import → export byte-identical", () => {
    const name = "C/C++, Rust and Go (embedded)";
    const imported = fromJsonResume({ basics: { name: "Dev" }, skills: [{ name }] });
    expect(imported.skills?.[0]?.name).toBe(name);
    const exported = toJsonResume(imported);
    expect(exported.skills?.[0]?.name).toBe(name);
  });
});

describe("toJsonResume", () => {
  const profile = candidateProfileSchema.parse({
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: {
      name: "Hana Smith",
      label: "Backend Engineer",
      url: "https://hanako.example.com",
      location: { countryCode: "JP", region: "JP-13" },
      profiles: [{ network: "GitHub", username: "hanako" }],
    },
    work: [
      {
        name: "ACME",
        position: "Engineer",
        department: "Payments team",
        team: "Billing Team",
        startDate: "2019-04",
        url: "https://acme.example.com",
      },
    ],
    education: [
      {
        institution: "University of Tokyo",
        area: "CS",
        startDate: "2011-04",
        endDate: "2015-03",
        url: "https://www.u-tokyo.ac.jp/",
      },
    ],
    skills: [{ name: "TypeScript", proficiency: { scale: "mw7", level: 5 } }],
    languages: [{ language: "ja", fluency: "fluent" }],
    certificates: [{ name: "AWS SAA", date: "2023-05", issuer: "AWS" }],
    awards: [{ title: "President Award", date: "2022", provenance: "inferred" }],
    publications: [
      {
        name: "Scaling payment infrastructure",
        publisher: "Technical Publishing",
        releaseDate: "2023-06",
        url: "https://gihyo.example.com/scaling-payments",
        summary: "Case study.",
        provenance: "provided",
      },
    ],
    projects: [
      {
        name: "matchwire",
        description: "AI-to-AI job matching platform.",
        highlights: ["Designed the contract"],
        keywords: ["TypeScript"],
        startDate: "2024-01",
        url: "https://github.com/example/matchwire",
        roles: ["Maintainer"],
        entity: "ACME",
        type: "application",
        provenance: "observed",
      },
    ],
    volunteer: [
      {
        organization: "Code for Japan",
        position: "Organizer",
        url: "https://www.code4japan.org/",
        startDate: "2021-04",
        summary: "Civic tech.",
        highlights: ["Hosted 10 events"],
      },
    ],
    interests: [{ name: "Distributed systems", keywords: ["Raft"] }],
    currentSalary: { amount: 9_000_000 },
    mobility: "open_to_move",
    desiredLocations: ["JP-13", "JP-27", "US"],
    desiredOccupations: [
      { id: "c40a2919-48a9-40ea-b506-1f34f693496d", name: "Site Reliability Engineer" },
      { id: "00000000-0000-4000-8000-000000000002", name: "IT Generalist" },
    ],
    desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
    desiredEmploymentTypes: ["FULL_TIME", "TEMPORARY"],
    desiredSalaries: [
      { currency: "JPY", min: 6_000_000, unit: "YEAR" },
      { currency: "USD", min: 100_000, unit: "YEAR" },
    ],
  });

  it("projects email only from the explicit auth boundary argument", () => {
    const legacyProfile = {
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith", email: "stale-profile@example.com" },
    } as unknown as CandidateProfile;
    expect(toJsonResume(legacyProfile).basics).not.toHaveProperty("email");

    const exported = toJsonResume(legacyProfile, { email: "current-signin@example.com" });
    expect(exported.basics.email).toBe("current-signin@example.com");
    expect(validateJsonResume(exported)).toBe(true);
    expect(fromJsonResume(exported)).toEqual({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
    });
    expect(() => toJsonResume(legacyProfile, { email: "not-an-email" })).toThrow(ZodError);
  });

  it("puts every JP first-class field under exactly its locked x_matchwire key", () => {
    const exported = toJsonResume(profile) as unknown as Record<string, Record<string, unknown>>;
    for (const [field, mapping] of Object.entries(jpExtensionFields)) {
      expect(exported.x_matchwire?.[mapping.xMatchwireKey]).toEqual(
        profile[field as keyof CandidateProfile],
      );
    }
    // ...and never as scattered top-level x_* keys.
    expect(Object.keys(exported).filter((key) => key.startsWith("x_"))).toEqual(["x_matchwire"]);
    // The standard `languages` section is a derived dual-write, a
    // display copy alongside — never a replacement of — x_matchwire.languages.
    expect(exported.languages).toEqual([{ language: "Japanese", fluency: "Fluent" }]);
    expect(exported.x_matchwire?.languages).toEqual(profile.languages);
  });

  it("never writes the retired keys: no desiredSalary, no cefr/jlpt under x_matchwire", () => {
    const exported = toJsonResume(profile) as unknown as Record<string, Record<string, unknown>>;
    expect(exported.x_matchwire).not.toHaveProperty("desiredSalary");
    expect(JSON.stringify(exported)).not.toContain('"cefr"');
    expect(JSON.stringify(exported)).not.toContain('"jlpt"');
    expect(fromJsonResume(toJsonResume(profile))).toEqual(profile);
  });

  it("exports structured proficiency under the skill entry's x_matchwire", () => {
    const exported = toJsonResume(profile);
    expect(exported.skills?.[0]?.x_matchwire.proficiency).toEqual({ scale: "mw7", level: 5 });
    expect(exported.skills?.[0]).not.toHaveProperty("level");
  });

  it("writes education / certificates / awards / profiles as standard JSON Resume sections", () => {
    const exported = toJsonResume(profile);
    expect(exported.education?.[0]).toEqual({
      institution: "University of Tokyo",
      url: "https://www.u-tokyo.ac.jp/",
      area: "CS",
      startDate: "2011-04",
      endDate: "2015-03",
      x_matchwire: { provenance: "provided" },
    });
    expect(exported.certificates?.[0]).toEqual({
      name: "AWS SAA",
      date: "2023-05",
      issuer: "AWS",
      x_matchwire: { provenance: "provided" },
    });
    expect(exported.awards?.[0]).toEqual({
      title: "President Award",
      date: "2022",
      x_matchwire: { provenance: "inferred" },
    });
    expect(exported.basics.url).toBe("https://hanako.example.com");
    expect(exported.basics.profiles).toEqual([{ network: "GitHub", username: "hanako" }]);
  });

  it("carries education.level under x_matchwire and round-trips it; the standard body is unchanged (ADR-0176)", () => {
    const withLevel = candidateProfileSchema.parse({
      schemaVersion: "4.3.0",
      basics: { name: "Hana Smith" },
      education: [
        { institution: "University of Tokyo", studyType: "Bachelor degree", level: "bachelor" },
      ],
    });
    const exported = toJsonResume(withLevel);
    expect(exported.education?.[0]).toEqual({
      institution: "University of Tokyo",
      studyType: "Bachelor degree",
      x_matchwire: { provenance: "provided", level: "bachelor" },
    });
    expect(fromJsonResume(exported)).toEqual(withLevel);
  });

  it("rejects an out-of-vocabulary x_matchwire education level on import (our namespace throws)", () => {
    expect(() =>
      fromJsonResume({
        basics: { name: "Hana Smith" },
        education: [{ institution: "University of Tokyo", x_matchwire: { level: "Bachelor" } }],
        x_matchwire: { schemaVersion: "4.3.0" },
      }),
    ).toThrow(ZodError);
  });

  it("exports certificate expiresAt and credentialId only inside x_matchwire", () => {
    const withFields = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
      certificates: [
        { name: "AWS SAA", date: "2023-05", expiresAt: "2026-05", credentialId: "AWS-ASA-12345" },
      ],
    });
    const exported = toJsonResume(withFields);
    expect(exported.certificates?.[0]).toEqual({
      name: "AWS SAA",
      date: "2023-05",
      x_matchwire: {
        provenance: "provided",
        expiresAt: "2026-05",
        credentialId: "AWS-ASA-12345",
      },
    });
    // The standard surface of the entry never gains the new keys...
    expect(exported.certificates?.[0]).not.toHaveProperty("expiresAt");
    expect(exported.certificates?.[0]).not.toHaveProperty("credentialId");
    // ...the oracle still accepts the output, and the round trip is identity.
    expect(validateJsonResume(exported)).toBe(true);
    expect(fromJsonResume(exported)).toEqual(withFields);
  });

  it("writes standard basics.location with exactly the present keys", () => {
    const exported = toJsonResume(profile);
    expect(exported.basics.location).toEqual({ countryCode: "JP", region: "JP-13" });
    // Standard slot only — nothing residence-related rides under x_matchwire.
    expect(exported.x_matchwire).not.toHaveProperty("location");
    expect(exported.x_matchwire).not.toHaveProperty("residence");
    expect(validateJsonResume(exported)).toBe(true);
  });

  it("exports a region-only residence without synthesizing countryCode", () => {
    const regionOnly = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith", location: { region: "JP-13" } },
    });
    const exported = toJsonResume(regionOnly);
    expect(exported.basics.location).toEqual({ region: "JP-13" });
    expect(exported.basics.location).not.toHaveProperty("countryCode");
    expect(validateJsonResume(exported)).toBe(true);
    expect(fromJsonResume(exported)).toEqual(regionOnly);
  });

  it("omits basics.location when the profile has no residence", () => {
    const without = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
    });
    expect(toJsonResume(without).basics).not.toHaveProperty("location");
  });

  it("writes one ordered standard-language entry per canonical entry without extra keys", () => {
    const withLanguages = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
      languages: [
        { language: "ja", fluency: "fluent", provenance: "observed" },
        { language: "en", fluency: "business" },
        { language: "eo" },
      ],
    });
    const exported = toJsonResume(withLanguages);
    expect(exported.languages).toEqual([
      { language: "Japanese", fluency: "Fluent" },
      { language: "English", fluency: "Business" },
      { language: "Esperanto" },
    ]);
    // Exactly language (+ derived fluency) — provenance etc. never leak in.
    expect(exported.languages?.map((entry) => Object.keys(entry))).toEqual([
      ["language", "fluency"],
      ["language", "fluency"],
      ["language"],
    ]);
    expect(validateJsonResume(exported)).toBe(true);
  });

  it("derives the standard fluency label from the common tier, or omits it when none is claimed", () => {
    const build = (entry: Record<string, unknown>) =>
      toJsonResume(
        candidateProfileSchema.parse({
          schemaVersion: CANDIDATE_PROFILE_VERSION,
          basics: { name: "Hana Smith" },
          languages: [entry],
        }),
      ).languages?.[0];
    expect(build({ language: "en", fluency: "business" })).toEqual({
      language: "English",
      fluency: "Business",
    });
    expect(build({ language: "ja", fluency: "native" })).toEqual({
      language: "Japanese",
      fluency: "Native",
    });
    expect(build({ language: "ja", fluency: "basic" })).toEqual({
      language: "Japanese",
      fluency: "Basic conversation",
    });
    expect(build({ language: "eo" })).toEqual({ language: "Esperanto" });
    expect(build({ language: "eo" })).not.toHaveProperty("fluency");
  });

  it("omits both language projections when the profile has no languages", () => {
    const without = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
    });
    const exported = toJsonResume(without);
    expect(exported).not.toHaveProperty("languages");
    expect(exported.x_matchwire).not.toHaveProperty("languages");
  });

  it("writes the four optional sections to standard slots with provenance-only x_matchwire", () => {
    const exported = toJsonResume(profile);
    expect(exported.publications?.[0]).toEqual({
      name: "Scaling payment infrastructure",
      publisher: "Technical Publishing",
      releaseDate: "2023-06",
      url: "https://gihyo.example.com/scaling-payments",
      summary: "Case study.",
      x_matchwire: { provenance: "provided" },
    });
    expect(exported.projects?.[0]).toEqual({
      name: "matchwire",
      description: "AI-to-AI job matching platform.",
      highlights: ["Designed the contract"],
      keywords: ["TypeScript"],
      startDate: "2024-01",
      url: "https://github.com/example/matchwire",
      roles: ["Maintainer"],
      entity: "ACME",
      type: "application",
      x_matchwire: { provenance: "observed" },
    });
    expect(exported.volunteer?.[0]).toEqual({
      organization: "Code for Japan",
      position: "Organizer",
      url: "https://www.code4japan.org/",
      startDate: "2021-04",
      summary: "Civic tech.",
      highlights: ["Hosted 10 events"],
      x_matchwire: { provenance: "provided" },
    });
    expect(exported.interests?.[0]).toEqual({
      name: "Distributed systems",
      keywords: ["Raft"],
      x_matchwire: { provenance: "provided" },
    });
    // Nothing section-shaped rides the top-level x_matchwire namespace.
    expect(exported.x_matchwire).not.toHaveProperty("publications");
    expect(exported.x_matchwire).not.toHaveProperty("projects");
    expect(exported.x_matchwire).not.toHaveProperty("volunteer");
    expect(exported.x_matchwire).not.toHaveProperty("interests");
    expect(validateJsonResume(exported)).toBe(true);
    expect(fromJsonResume(exported)).toEqual(profile);
  });

  it("writes work.url and education.url to standard slots and round-trips them", () => {
    const exported = toJsonResume(profile);
    expect(exported.work?.[0]?.url).toBe("https://acme.example.com");
    expect(exported.education?.[0]?.url).toBe("https://www.u-tokyo.ac.jp/");
    expect(exported.work?.[0]?.x_matchwire).not.toHaveProperty("url");
    expect(exported.education?.[0]?.x_matchwire).not.toHaveProperty("url");
    expect(fromJsonResume(exported)).toEqual(profile);
  });

  it("omits valueless keys so minimal optional-section entries stay minimal", () => {
    const minimal = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
      publications: [{ name: "A paper" }],
      projects: [{ name: "App" }],
      volunteer: [{ organization: "NPO" }],
      interests: [{ name: "OSS" }],
    });
    const exported = toJsonResume(minimal);
    expect(exported.publications?.[0]).toEqual({
      name: "A paper",
      x_matchwire: { provenance: "provided" },
    });
    expect(exported.projects?.[0]).toEqual({
      name: "App",
      x_matchwire: { provenance: "provided" },
    });
    expect(exported.volunteer?.[0]).toEqual({
      organization: "NPO",
      x_matchwire: { provenance: "provided" },
    });
    expect(exported.interests?.[0]).toEqual({
      name: "OSS",
      x_matchwire: { provenance: "provided" },
    });
    expect(validateJsonResume(exported)).toBe(true);
    expect(fromJsonResume(exported)).toEqual(minimal);
  });

  it("omits optional-section keys when the profile has none of those sections", () => {
    const without = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
    });
    const exported = toJsonResume(without);
    expect(exported).not.toHaveProperty("publications");
    expect(exported).not.toHaveProperty("projects");
    expect(exported).not.toHaveProperty("volunteer");
    expect(exported).not.toHaveProperty("interests");
  });

  it("exports departments and teams under the work entry's x_matchwire extension", () => {
    const exported = toJsonResume(profile);
    expect(exported.work?.[0]?.x_matchwire).toEqual({
      provenance: "provided",
      department: "Payments team",
      team: "Billing Team",
    });
    expect(exported.work?.[0]).not.toHaveProperty("department");
    expect(exported.work?.[0]).not.toHaveProperty("team");
  });

  it("exports canonical-only work fields inside x_matchwire while standard keys stay byte-identical", () => {
    const bareEntry = { name: "ACME", position: "Engineer", startDate: "2019-04" };
    const build = (extra: Record<string, unknown>) =>
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Hana Smith" },
        work: [{ ...bareEntry, ...extra }],
      });
    const without = toJsonResume(build({}));
    const withFields = toJsonResume(
      build({
        employmentType: "CONTRACTOR",
        workplaceType: "full",
        location: "JP-13",
        sideJob: true,
      }),
    );

    expect(withFields.work?.[0]?.x_matchwire).toEqual({
      provenance: "provided",
      employmentType: "CONTRACTOR",
      workplaceType: "full",
      location: "JP-13",
      sideJob: true,
    });
    // The standard surface of the entry is byte-identical with and without
    // the new fields, and the standard `location` key is never written.
    const standardKeys = ({ x_matchwire: _ignored, ...standard }: Record<string, unknown>) =>
      standard;
    expect(standardKeys(withFields.work?.[0] as Record<string, unknown>)).toEqual(
      standardKeys(without.work?.[0] as Record<string, unknown>),
    );
    expect(withFields.work?.[0]).not.toHaveProperty("location");
    expect(validateJsonResume(withFields)).toBe(true);
  });

  it("carries work/education current under x_matchwire and round-trips it", () => {
    const profile = candidateProfileSchema.parse({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Hana Smith" },
      work: [
        {
          name: "ACME Ltd.",
          position: "Senior Engineer",
          startDate: "2019-04",
          current: true,
          provenance: "provided",
        },
      ],
      education: [
        {
          institution: "University of Tokyo",
          startDate: "2024-04",
          current: true,
          provenance: "provided",
        },
      ],
    });
    const exported = toJsonResume(profile);
    // No standard field exists — the flag rides only the entry's x_matchwire.
    expect(exported.work?.[0]).not.toHaveProperty("current");
    expect(exported.work?.[0]?.x_matchwire).toEqual({ provenance: "provided", current: true });
    expect(exported.education?.[0]).not.toHaveProperty("current");
    expect(exported.education?.[0]?.x_matchwire).toEqual({ provenance: "provided", current: true });
    expect(validateJsonResume(exported)).toBe(true);
    expect(fromJsonResume(exported)).toEqual(profile);
  });

  it("imports a STANDARD start-only work entry without inventing current (the write choke heals it)", () => {
    const imported = fromJsonResume({
      basics: { name: "Hana Smith" },
      work: [{ name: "ACME", position: "Engineer", startDate: "2019-04" }],
    });
    expect(imported.work?.[0]?.startDate).toBe("2019-04");
    expect(imported.work?.[0]).not.toHaveProperty("current");
  });
});

// ---------------------------------------------------------------------------
// Round-trip property (fast-check, ADR-0045)
// ---------------------------------------------------------------------------

const trimmedString = fc
  .string({ minLength: 1, maxLength: 30 })
  .map((s) => (s.trim().length > 0 ? s.trim() : "x"));

const skillName = fc.oneof(
  trimmedString,
  fc.constantFrom(
    "C/C++, Rust and Go",
    "TypeScript / JavaScript",
    "Customer relations, consultative sales",
  ),
);

const isoDate = fc
  .tuple(
    fc.integer({ min: 1980, max: 2029 }),
    fc.integer({ min: 1, max: 12 }),
    fc.integer({ min: 1, max: 28 }),
    fc.integer({ min: 0, max: 2 }),
  )
  .map(([year, month, day, precision]) => {
    const mm = String(month).padStart(2, "0");
    const dd = String(day).padStart(2, "0");
    return precision === 0 ? `${year}` : precision === 1 ? `${year}-${mm}` : `${year}-${mm}-${dd}`;
  });

const provenance = fc.constantFrom("provided", "observed", "inferred");

const url = fc.constantFrom(
  "https://example.com",
  "https://github.com/hanako",
  "https://www.ipa.go.jp/shiken",
);

/** Country-only, region-only, and consistent-pair residences. */
const residenceLocation = fc
  .tuple(fc.constantFrom("JP-13", "JP-01", "US-CA", "DE-BE"), fc.integer({ min: 0, max: 2 }))
  .map(([region, shape]) => {
    const countryCode = region.slice(0, 2);
    if (shape === 0) return { countryCode };
    if (shape === 1) return { region };
    return { countryCode, region };
  });

const rawProfile = fc.record(
  {
    schemaVersion: fc.constantFrom("4.0.0", "4.1.0", "4.2.3", "4.10.0"),
    basics: fc.record(
      {
        name: trimmedString,
        label: fc.string({ maxLength: 20 }),
        summary: fc.string({ maxLength: 40 }),
        url,
        location: residenceLocation,
        profiles: fc.array(
          fc.record(
            { network: trimmedString, username: fc.string({ maxLength: 15 }), url },
            { requiredKeys: ["network"] },
          ),
          { maxLength: 3 },
        ),
      },
      { requiredKeys: ["name"] },
    ),
    work: fc.array(
      fc.record(
        {
          name: trimmedString,
          position: trimmedString,
          department: trimmedString,
          team: trimmedString,
          startDate: isoDate,
          endDate: isoDate,
          summary: fc.string({ maxLength: 40 }),
          highlights: fc.array(fc.string({ maxLength: 20 }), { maxLength: 3 }),
          employmentType: fc.constantFrom(
            "FULL_TIME",
            "PART_TIME",
            "CONTRACTOR",
            "TEMPORARY",
            "INTERN",
          ),
          workplaceType: fc.constantFrom("none", "hybrid", "full"),
          location: fc.constantFrom("JP-13", "JP-01", "US-CA", "DE-BE"),
          sideJob: fc.boolean(),
          current: fc.boolean(),
          url,
          provenance,
        },
        { requiredKeys: ["name", "position"] },
      ),
      { maxLength: 3 },
    ),
    education: fc.array(
      fc.record(
        {
          institution: trimmedString,
          area: fc.string({ maxLength: 20 }),
          studyType: fc.string({ maxLength: 15 }),
          level: fc.constantFrom(...CANDIDATE_EDUCATION_LEVELS),
          startDate: isoDate,
          endDate: isoDate,
          current: fc.boolean(),
          score: fc.string({ maxLength: 10 }),
          courses: fc.array(fc.string({ maxLength: 20 }), { maxLength: 3 }),
          url,
          provenance,
        },
        { requiredKeys: ["institution"] },
      ),
      { maxLength: 3 },
    ),
    publications: fc.array(
      fc.record(
        {
          name: trimmedString,
          publisher: fc.string({ maxLength: 20 }),
          releaseDate: isoDate,
          url,
          summary: fc.string({ maxLength: 40 }),
          provenance,
        },
        { requiredKeys: ["name"] },
      ),
      { maxLength: 3 },
    ),
    projects: fc.array(
      fc.record(
        {
          name: trimmedString,
          description: fc.string({ maxLength: 40 }),
          highlights: fc.array(fc.string({ maxLength: 20 }), { maxLength: 3 }),
          keywords: fc.array(fc.string({ maxLength: 15 }), { maxLength: 3 }),
          startDate: isoDate,
          endDate: isoDate,
          url,
          roles: fc.array(fc.string({ maxLength: 15 }), { maxLength: 3 }),
          entity: fc.string({ maxLength: 20 }),
          type: fc.string({ maxLength: 15 }),
          provenance,
        },
        { requiredKeys: ["name"] },
      ),
      { maxLength: 3 },
    ),
    volunteer: fc.array(
      fc.record(
        {
          organization: trimmedString,
          position: fc.string({ maxLength: 20 }),
          url,
          startDate: isoDate,
          endDate: isoDate,
          summary: fc.string({ maxLength: 40 }),
          highlights: fc.array(fc.string({ maxLength: 20 }), { maxLength: 3 }),
          provenance,
        },
        { requiredKeys: ["organization"] },
      ),
      { maxLength: 3 },
    ),
    interests: fc.array(
      fc.record(
        {
          name: trimmedString,
          keywords: fc.array(fc.string({ maxLength: 15 }), { maxLength: 3 }),
          provenance,
        },
        { requiredKeys: ["name"] },
      ),
      { maxLength: 3 },
    ),
    certificates: fc.array(
      fc.record(
        {
          name: trimmedString,
          date: isoDate,
          expiresAt: isoDate,
          issuer: fc.string({ maxLength: 20 }),
          credentialId: trimmedString,
          url,
          provenance,
        },
        { requiredKeys: ["name"] },
      ),
      { maxLength: 3 },
    ),
    awards: fc.array(
      fc.record(
        {
          title: trimmedString,
          date: isoDate,
          awarder: fc.string({ maxLength: 20 }),
          summary: fc.string({ maxLength: 40 }),
          provenance,
        },
        { requiredKeys: ["title"] },
      ),
      { maxLength: 3 },
    ),
    skills: fc.array(
      fc.record(
        {
          name: skillName,
          proficiency: fc.record({
            scale: fc.constant("mw7"),
            level: fc.integer({ min: 1, max: 7 }),
          }),
          keywords: fc.array(fc.string({ maxLength: 15 }), { maxLength: 3 }),
          provenance,
        },
        { requiredKeys: ["name"] },
      ),
      { maxLength: 3 },
    ),
    languages: fc.array(
      fc.record(
        {
          language: fc.constantFrom(...LANGUAGE_CODES),
          fluency: fc.constantFrom(...LANGUAGE_FLUENCY_LEVELS),
          provenance,
        },
        { requiredKeys: ["language"] },
      ),
      { maxLength: 3 },
    ),
    currentSalary: fc.record({ amount: fc.nat({ max: 50_000_000 }) }),
    mobility: fc.constantFrom("actively_looking", "open_to_move", "not_looking"),
    // Absent fields represent unset preferences. An empty array would fail validation.
    desiredLocations: fc.uniqueArray(
      fc.constantFrom("JP-13", "JP-01", "JP-27", "US-CA", "DE-BE", "US", "JP", "SG"),
      { minLength: 1, maxLength: 3 },
    ),
    // Occupation references { id, name }; `selector` enforces the by-id dedup refinement.
    desiredOccupations: fc.uniqueArray(
      fc.record({
        id: fc.constantFrom(
          "c40a2919-48a9-40ea-b506-1f34f693496d",
          "1d6b4b8e-0000-4000-8000-000000000000",
          "f2b15a0e-0000-4000-8000-000000000000",
          "00000000-0000-4000-8000-000000000002",
        ),
        name: fc.constantFrom("Site Reliability Engineer", "IT Generalist", "Accounting"),
      }),
      { maxLength: 4, selector: (o) => o.id },
    ),
    // Contiguous range over the six office-frequency levels, with endpoints ordered by construction.
    desiredOfficeFrequency: fc.constantFrom(
      { min: "remote_only", max: "remote_only" },
      { min: "remote_only", max: "office_daily" },
      { min: "office_monthly", max: "office_3_4_days" },
      { min: "office_daily_remote_ok", max: "office_daily_remote_ok" },
      { min: "office_daily", max: "office_daily" },
    ),
    // Absent fields represent unset preferences. An empty array would fail validation.
    desiredEmploymentTypes: fc.constantFrom(
      ["FULL_TIME"],
      ["TEMPORARY", "FULL_TIME"],
      ["FULL_TIME", "PART_TIME", "CONTRACTOR", "TEMPORARY", "INTERN"],
    ),
    // Desired-salary floor per currency; currencies are unique by construction. `[]` is its own stored
    // representation.
    desiredSalaries: fc.constantFrom(
      [],
      [{ currency: "JPY", min: 5_000_000 }],
      [
        { currency: "JPY", min: 5_000_000, max: 8_000_000 },
        { currency: "USD", min: 90_000 },
      ],
      [{ currency: "KWD", min: 20_000, unit: "YEAR" }],
    ),
  },
  { requiredKeys: ["schemaVersion", "basics"] },
);

/** Arbitrary VALID canonical profiles (parse also fills defaults). */
const canonicalProfile = rawProfile.map((raw) => candidateProfileSchema.parse(raw));

describe("round-trip property", () => {
  it("fromJsonResume(toJsonResume(p)) is identity for arbitrary canonical profiles", () => {
    fc.assert(
      fc.property(canonicalProfile, (profile) => {
        expect(fromJsonResume(toJsonResume(profile))).toEqual(profile);
      }),
    );
  });

  it("toJsonResume(p) always validates against the vendored JSON Resume schema", () => {
    fc.assert(
      fc.property(canonicalProfile, (profile) => {
        expect(validateJsonResume(toJsonResume(profile))).toBe(true);
      }),
    );
  });
});
