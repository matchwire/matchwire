import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS,
  type CandidateProfile,
  candidateProfileMatchReadiness,
  type CandidateProfileStructuredSectionId,
  type JobPosting,
  CANDIDATE_PROFILE_VERSION,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { chunkJob, chunkResume } from "./chunk";
import { splitText } from "./split";

const resume: CandidateProfile = {
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: {
    name: "Aoi Tanaka",
    label: "Backend Engineer",
    summary: "Ten years building payment APIs.",
  },
  work: [
    {
      name: "Acme",
      position: "Senior Engineer",
      summary: "Led the payments team.",
      highlights: ["Cut p95 latency 40%"],
      provenance: "provided",
    },
  ],
  skills: [{ name: "TypeScript", keywords: ["Node.js", "Drizzle"], provenance: "provided" }],
};

const job: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Staff Engineer",
  description: "Build the bidirectional matching engine.",
  hiringOrganization: { name: "matchwire" },
  skills: ["TypeScript", "Postgres"],
};

describe("chunkResume", () => {
  it("emits section-tagged chunks for each resume section", () => {
    const chunks = chunkResume(resume);
    const sections = new Set(chunks.map((chunk) => chunk.metadata.section));
    expect(sections).toEqual(new Set(["basics", "summary", "work", "skills"]));
    expect(chunks.every((chunk) => chunk.metadata.source === "resume")).toBe(true);
  });
});

describe("chunkResume agrees with readiness", () => {
  const basicsOnly: CandidateProfile = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    basics: { name: "Pat Lee" },
  };

  // Adding a section to the readiness check must also exercise its chunk emitter.
  const singleSectionFixtures = {
    work: {
      ...basicsOnly,
      work: [{ name: "Acme", position: "Engineer", provenance: "provided" }],
    },
    education: {
      ...basicsOnly,
      education: [
        {
          institution: "Umegaoka Institute of Technology",
          area: "Computer Science",
          studyType: "Bachelor",
          startDate: "2015-04",
          endDate: "2019-03",
          provenance: "provided",
        },
      ],
    },
  } satisfies Record<CandidateProfileStructuredSectionId, CandidateProfile>;

  it("skills, certificate and language-only profiles emit content chunks despite failing readiness", () => {
    const outsideTheGate: CandidateProfile = {
      ...basicsOnly,
      skills: [{ name: "TypeScript", provenance: "provided" }],
      certificates: [{ name: "AWS SAA", issuer: "AWS", date: "2020-06", provenance: "provided" }],
      languages: [{ language: "en", fluency: "business", provenance: "provided" }],
    };
    expect(candidateProfileMatchReadiness(outsideTheGate).ready).toBe(false);
    const sections = chunkResume(outsideTheGate).map((chunk) => chunk.metadata.section);
    expect(sections).toEqual(expect.arrayContaining(["skills", "certificates", "languages"]));
  });

  it("every ready single-section profile emits a content chunk with that section ID", () => {
    for (const id of CANDIDATE_PROFILE_STRUCTURED_SECTION_IDS) {
      const profile = singleSectionFixtures[id];
      expect(candidateProfileMatchReadiness(profile).ready).toBe(true);
      const content = chunkResume(profile).filter((chunk) => chunk.metadata.section !== "basics");
      expect(content.length, `section ${id} must emit a content chunk`).toBeGreaterThan(0);
      expect(content.map((chunk) => chunk.metadata.section)).toContain(id);
    }
  });

  it("education emits one chunk per entry using the shared formatter verbatim as work does", () => {
    const profile: CandidateProfile = {
      ...basicsOnly,
      education: [
        ...(singleSectionFixtures.education.education ?? []),
        {
          institution: "Shirokane Graduate School",
          area: "Distributed Systems",
          studyType: "Master",
          startDate: "2019-04",
          provenance: "provided",
        },
      ],
    };
    const rows = chunkResume(profile).filter((chunk) => chunk.metadata.section === "education");
    expect(rows.map((chunk) => chunk.text)).toEqual([
      "Umegaoka Institute of Technology / Computer Science / Bachelor / 2015-04 / 2019-03",
      "Shirokane Graduate School / Distributed Systems / Master / 2019-04",
    ]);
  });

  it("certificates join all entries into a single section chunk like skills", () => {
    const profile: CandidateProfile = {
      ...basicsOnly,
      certificates: [
        { name: "AWS SAA", issuer: "AWS", date: "2020-06", provenance: "provided" },
        { name: "Applied Information Technology Engineer", issuer: "IPA", provenance: "provided" },
      ],
    };
    const rows = chunkResume(profile).filter((chunk) => chunk.metadata.section === "certificates");
    expect(rows.map((chunk) => chunk.text)).toEqual([
      "AWS SAA / AWS / 2020-06\nApplied Information Technology Engineer / IPA",
    ]);
  });

  it("languages share one chunk with English names and optional proficiency tier labels", () => {
    const profile: CandidateProfile = {
      ...basicsOnly,
      languages: [
        { language: "en", fluency: "business", provenance: "provided" },
        { language: "fr", fluency: "daily", provenance: "provided" },
        // No tier claimed: the English name alone still feeds the search belly.
        { language: "de", provenance: "provided" },
      ],
    };
    const rows = chunkResume(profile).filter((chunk) => chunk.metadata.section === "languages");
    expect(rows.map((chunk) => chunk.text)).toEqual(["English: business\nFrench: daily\nGerman"]);
  });
});

describe("chunkJob", () => {
  const skillRequirements: JobPosting["skillRequirements"] = [
    { name: "TypeScript", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
    { name: "Go", necessity: "preferred", detail: "Cloud services" },
  ];
  const skills = ["TypeScript", "Go"];

  it.each([
    { source: "neither list", fields: { skills: undefined }, expected: [] },
    { source: "flat", fields: { skills }, expected: ["TypeScript\nGo"] },
    {
      source: "structured",
      fields: { skills: undefined, skillRequirements },
      expected: ["TypeScript\nGo"],
    },
    { source: "editor", fields: { skills, skillRequirements }, expected: ["TypeScript\nGo"] },
    {
      source: "mixed",
      fields: { skills: ["Rust", "TypeScript"], skillRequirements },
      expected: ["Rust\nTypeScript\nGo"],
    },
    {
      source: "distinct spellings",
      fields: { skills: ["Go", "go", "go"], skillRequirements },
      expected: ["Go\ngo\nTypeScript"],
    },
  ])("indexes each exact skill name once in list order ($source)", ({ fields, expected }) => {
    const rows = chunkJob({ ...job, ...fields }).filter(
      (chunk) => chunk.metadata.section === "skills",
    );
    expect(rows.map((chunk) => chunk.text)).toEqual(expected);
  });

  it("emits title, description, and skills sections", () => {
    const sections = chunkJob(job).map((chunk) => chunk.metadata.section);
    expect(sections).toEqual(["title", "description", "skills"]);
  });
});

describe("splitText", () => {
  function expectIntact(text: string, size?: number) {
    const pieces = splitText(text, { size });
    for (const piece of pieces) {
      expect(piece).not.toMatch(/[\uD800-\uDFFF]/u);
      expect(piece.length).toBeGreaterThan(0);
      if (size === 1) expect([...piece]).toHaveLength(1);
      else expect(piece.length).toBeLessThanOrEqual(size ?? 512);
    }
    expect(pieces.map((piece) => Buffer.from(piece).toString()).join("")).toBe(text);
    return pieces;
  }

  it.each([510, 511, 512])("keeps the rocket intact after %i UTF-16 units", (length) => {
    const prefix = "あ".repeat(length);
    const pieces = expectIntact(`${prefix}🚀新規事業`);
    expect(pieces[0]).toBe(length === 510 ? `${prefix}🚀` : prefix);
  });

  it("advances by a whole code point even at size one", () => {
    expect(splitText("🚀🚀a", { size: 1 })).toEqual(["🚀", "🚀", "a"]);
  });

  it("preserves unseparated Unicode runs across independent UTF-8 round trips", () => {
    const run = fc
      .string({ unit: "binary", minLength: 1, maxLength: 80 })
      .filter((s) => !/\s/u.test(s));
    fc.assert(
      fc.property(run, fc.integer({ min: 1, max: 16 }), (text, size) => {
        expectIntact(text, size);
      }),
    );
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    "rejects size %s before splitting",
    (size) => {
      expect(() => splitText("", { size })).toThrow(RangeError);
    },
  );

  it("trims first and prefers paragraphs to lines, sentences and words", () => {
    expect(splitText("  a\n\nb\nc. d e f g  ", { size: 8 })).toEqual(["a", "b", "c", "d e f g"]);
  });

  it("returns short text as a single chunk", () => {
    expect(splitText("hello world")).toEqual(["hello world"]);
  });

  it("returns an empty array for blank text", () => {
    expect(splitText("   ")).toEqual([]);
  });

  it("splits long text into pieces within the size limit", () => {
    const long = Array.from({ length: 60 }, (_, i) => `Sentence number ${i}.`).join(" ");
    const pieces = splitText(long, { size: 100 });
    expect(pieces.length).toBeGreaterThan(1);
    expect(pieces.every((piece) => piece.length <= 100)).toBe(true);
  });

  it("hard-cuts a run with no separator into fixed-size slices", () => {
    expect(splitText("a".repeat(250), { size: 100 })).toEqual([
      "a".repeat(100),
      "a".repeat(100),
      "a".repeat(50),
    ]);
  });
});

describe("chunkJob — the contact never enters the chunks (ADR-0216)", () => {
  it("a posting with a contact chunks identically to one without", () => {
    const withContact: JobPosting = {
      ...job,
      contact: { phone: "03-1234-5678", email: "hr@example.com", note: "Direct recruiting line" },
    };
    expect(chunkJob(withContact)).toEqual(chunkJob(job));
    expect(JSON.stringify(chunkJob(withContact))).not.toContain("hr@example.com");
  });

  it("a posting with an employer address chunks identically to one without", () => {
    const withAddress: JobPosting = {
      ...job,
      hiringOrganization: {
        ...job.hiringOrganization,
        address: "Level 10, 1-1-1 Marunouchi, Chiyoda, Tokyo",
      },
    };
    expect(chunkJob(withAddress)).toEqual(chunkJob(job));
    expect(JSON.stringify(chunkJob(withAddress))).not.toContain("Marunouchi");
  });
});
