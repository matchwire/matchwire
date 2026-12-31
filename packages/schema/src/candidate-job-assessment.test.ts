import { describe, expect, it } from "vitest";
import type { CandidateProfile } from "./candidate";
import {
  ASSESSMENT_GAP_SECTIONS,
  ASSESSMENT_MATERIAL_MAX_LENGTH,
  ASSESSMENT_MAX_WORK_MATERIALS,
  type AssessmentMaterial,
  assessmentGapStands,
  buildAssessmentMaterials,
  buildProfileMaterials,
  candidateJobAssessmentPayloadSchema,
  emptyAskableSections,
  storedCandidateJobAssessmentPayloadSchema,
} from "./candidate-job-assessment";
import type { JobPosting } from "./job";
import { frameFromProfile } from "./job-frame";
import type { SupportedLocale } from "./person-settings";
import { CANDIDATE_PROFILE_VERSION, JOB_POSTING_VERSION } from "./version";

const posting: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "Backend Engineer",
  description: "We are hiring a backend engineer to design and operate payment infrastructure.",
  hiringOrganization: { name: "Acme Ltd." },
  jobLocation: "JP-13",
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 6_000_000, max: 9_000_000, unit: "YEAR" },
};

const fullProfile = (): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Taro Yamada", label: "Backend Engineer", summary: "Seven years in payments." },
  work: [
    {
      name: "ACME Corp",
      position: "Software Engineer",
      summary: "Designed and operated billing infrastructure.",
      provenance: "provided",
    },
    {
      name: "Beta Inc",
      position: "Engineer",
      summary: "Brought inventory management in house.",
      provenance: "provided",
    },
  ],
  skills: [
    { name: "TypeScript", provenance: "provided" },
    { name: "PostgreSQL", provenance: "provided" },
  ],
  languages: [
    { language: "ja", fluency: "native", provenance: "provided" },
    { language: "en", fluency: "business", provenance: "provided" },
  ],
  education: [
    {
      institution: "University of Tokyo",
      area: "Computer science",
      studyType: "Bachelor degree",
      startDate: "2012-04",
      endDate: "2016-03",
      score: "3.8/4.0",
      provenance: "provided",
    },
  ],
  certificates: [
    {
      name: "AWS SAA",
      issuer: "AWS",
      date: "2021-06",
      credentialId: "SAA-123456",
      provenance: "provided",
    },
  ],
  projects: [
    {
      name: "Campus job recommendation app",
      description: "Designed and built job recommendations for students.",
      roles: ["Development lead"],
      highlights: ["Tested with 100 users"],
      keywords: ["TypeScript", "Recommendation system"],
      provenance: "provided",
    },
  ],
  awards: [
    {
      title: "Dean Award",
      awarder: "University of Tokyo",
      date: "2016-03",
      summary: "Recognized the graduation project.",
      provenance: "provided",
    },
  ],
  publications: [
    {
      name: "Evaluating job recommendations",
      publisher: "Information Processing Society",
      releaseDate: "2016-02",
      summary: "Reported recommendation accuracy.",
      provenance: "provided",
    },
  ],
  volunteer: [
    {
      organization: "Code for Japan",
      position: "Mentor",
      startDate: "2015-04",
      summary: "Supported student developers.",
      highlights: ["Guided three teams"],
      provenance: "provided",
    },
  ],
  desiredLocations: ["JP-13"],
  desiredSalaries: [{ currency: "JPY", min: 7_000_000, unit: "YEAR" }],
  desiredOfficeFrequency: { min: "remote_only", max: "office_1_2_days" },
});

const materialsOf = (profile: CandidateProfile) =>
  buildAssessmentMaterials({ posting, profile, frame: frameFromProfile(profile), locale: "ja" });

const refsOf = (materials: readonly AssessmentMaterial[]): string[] =>
  materials.map((material) => `${material.kind} ${material.ref}`);

describe("buildProfileMaterials on the anonymous arm", () => {
  it("a document without basics yields no profile:headline / profile:summary; every other ref keeps its order", () => {
    const { basics: _basics, ...anonymous } = fullProfile();
    const full = buildProfileMaterials(fullProfile(), "ja");
    const projected = buildProfileMaterials(anonymous, "ja");
    expect(projected.map((material) => material.ref)).toEqual([
      "profile:work[0]",
      "profile:work[1]",
      "profile:skills",
      "profile:languages",
      "profile:education",
      "profile:certificates",
      "profile:projects",
      "profile:awards",
      "profile:publications",
      "profile:volunteer",
    ]);
    // The anonymous materials are exactly the full materials minus the two basics-sourced refs —
    // same refs, same texts, same order.
    expect(projected).toEqual(
      full.filter(
        (material) => material.ref !== "profile:headline" && material.ref !== "profile:summary",
      ),
    );
    // Nothing the basics block held survives as text anywhere in the projection.
    for (const material of projected) {
      expect(material.text).not.toContain("Backend Engineer");
      expect(material.text).not.toContain("Seven years in payments.");
      expect(material.text).not.toContain("Taro Yamada");
    }
  });

  it("a document with basics still yields both basics-sourced refs first (buildAssessmentMaterials is unchanged)", () => {
    expect(
      buildProfileMaterials(fullProfile(), "ja")
        .slice(0, 2)
        .map((material) => material.ref),
    ).toEqual(["profile:headline", "profile:summary"]);
  });
});

describe("profile:skills carries the declared tier by the editor's own label", () => {
  const skills: CandidateProfile["skills"] = [
    { name: "TypeScript", proficiency: { scale: "mw7", level: 6 }, provenance: "provided" },
    { name: "Go", proficiency: { scale: "mw7", level: 2 }, provenance: "provided" },
    { name: "Rust", provenance: "provided" },
  ];
  const skillsText = (profile: CandidateProfile, locale: "ja" | "en") =>
    buildProfileMaterials(profile, locale).find((material) => material.ref === "profile:skills")
      ?.text;

  it("writes `name: tier label` in the run locale for a declared tier and the bare name otherwise", () => {
    const profile = { ...fullProfile(), skills };
    expect(skillsText(profile, "ja")).toBe(
      "TypeScript: 4 — 主導・助言, Go: 2 — 指示のもとで遂行, Rust",
    );
    expect(skillsText(profile, "en")).toBe(
      "TypeScript: 4 — Lead and advise, Go: 2 — Deliver under direction, Rust",
    );
  });

  it("a profile with no declared tier projects the same bytes as before, in every locale", () => {
    // Changing this text would invalidate stored digests for people who declared no tier.
    expect(skillsText(fullProfile(), "ja")).toBe("TypeScript, PostgreSQL");
    expect(skillsText(fullProfile(), "en")).toBe("TypeScript, PostgreSQL");
  });

  it("a blank name drops out with its tier, and the gap faces keep reading names only", () => {
    const profile = {
      ...fullProfile(),
      skills: [
        { name: "  ", proficiency: { scale: "mw7", level: 7 }, provenance: "provided" },
        ...skills,
      ],
    } as CandidateProfile;
    expect(skillsText(profile, "ja")).toBe(
      "TypeScript: 4 — 主導・助言, Go: 2 — 指示のもとで遂行, Rust",
    );
    expect(assessmentGapStands("skills", profile)).toBe(false);
  });

  it("the stored mw7 digit never appears — a level the editor rounds is written as the rounded tier", () => {
    const profile = {
      ...fullProfile(),
      skills: [{ name: "SQL", proficiency: { scale: "mw7", level: 5 }, provenance: "provided" }],
    } as CandidateProfile;
    expect(skillsText(profile, "ja")).toBe("SQL: 4 — 主導・助言");
  });
});

describe("buildAssessmentMaterials (AC2/AC3)", () => {
  it("projects posting, profile and frame into refs that evidence can name", () => {
    const { materials, gaps } = materialsOf(fullProfile());
    expect(refsOf(materials)).toEqual([
      "posting posting:title",
      "posting posting:org",
      "posting posting:excerpt",
      "posting posting:location",
      "posting posting:remote",
      "posting posting:salary",
      "profile profile:headline",
      "profile profile:summary",
      "profile profile:work[0]",
      "profile profile:work[1]",
      "profile profile:skills",
      "profile profile:languages",
      "profile profile:education",
      "profile profile:certificates",
      "profile profile:projects",
      "profile profile:awards",
      "profile profile:publications",
      "profile profile:volunteer",
      "frame frame:locations",
      "frame frame:salary",
    ]);
    // A complete profile has no empty slots at all.
    expect(gaps).toEqual([]);
    // Every material carries real text — an empty material would be a citable ref that says nothing.
    for (const material of materials) expect(material.text.trim()).not.toBe("");
  });

  it("aggregates languages / education / certificates from exactly the adjudicated subfields", () => {
    const { materials } = materialsOf(fullProfile());
    const textOf = (ref: string) => materials.find((material) => material.ref === ref)?.text;
    expect(textOf("profile:languages")).toBe("日本語: 母語; 英語: ビジネス会話");
    // Dates stay raw isoDate values (the formatWorkEntry precedent); score never rides.
    expect(textOf("profile:education")).toBe(
      "University of Tokyo / Computer science / Bachelor degree / 2012-04 / 2016-03",
    );
    expect(textOf("profile:education")).not.toContain("3.8/4.0");
    // name / issuer / date only; credentialId never rides.
    expect(textOf("profile:certificates")).toBe("AWS SAA / AWS / 2021-06");
    expect(textOf("profile:certificates")).not.toContain("SAA-123456");
  });

  it("writes a language as the name and the rung name the editor shows, in the run locale", () => {
    const languages: CandidateProfile["languages"] = [
      { language: "ja", fluency: "native", provenance: "provided" },
      { language: "en", fluency: "business", provenance: "provided" },
      { language: "fr", provenance: "provided" },
    ];
    const textOf = (locale: SupportedLocale) =>
      buildProfileMaterials({ ...fullProfile(), languages }, locale).find(
        (material) => material.ref === "profile:languages",
      )?.text;
    expect(textOf("ja")).toBe("日本語: 母語; 英語: ビジネス会話; フランス語");
    expect(textOf("en")).toBe("Japanese: Native; English: Business; French");
    expect(textOf("zh-Hans")).toBe("日语: 母语; 英语: 商务沟通; 法语");
    expect(textOf("zh-Hant")).toBe("日文: 母語; 英文: 商務溝通; 法文");
    // A profile with no language projects the same bytes in every locale.
    const bare = { ...fullProfile(), skills: [], languages: [] };
    expect(buildProfileMaterials(bare, "ja")).toEqual(buildProfileMaterials(bare, "en"));
  });

  it("projects early-career accomplishments into bounded stable refs", () => {
    const { materials } = materialsOf(fullProfile());
    const textOf = (ref: string) => materials.find((material) => material.ref === ref)?.text;

    expect(textOf("profile:projects")).toBe(
      "Campus job recommendation app / Designed and built job recommendations for students. / Development lead / Tested with 100 users / TypeScript, Recommendation system",
    );
    expect(textOf("profile:awards")).toBe(
      "Dean Award / University of Tokyo / 2016-03 / Recognized the graduation project.",
    );
    expect(textOf("profile:publications")).toBe(
      "Evaluating job recommendations / Information Processing Society / 2016-02 / Reported recommendation accuracy.",
    );
    expect(textOf("profile:volunteer")).toBe(
      "Mentor / Code for Japan / 2015-04 / Supported student developers. / Guided three teams",
    );
    for (const ref of [
      "profile:projects",
      "profile:awards",
      "profile:publications",
      "profile:volunteer",
    ]) {
      expect(textOf(ref)?.length).toBeLessThanOrEqual(ASSESSMENT_MATERIAL_MAX_LENGTH);
    }
  });

  it("raises exactly the gap kind each empty slot names", () => {
    const cases: [string, Partial<CandidateProfile>, string[]][] = [
      ["no work history", { work: [] }, ["work_history"]],
      ["no skills", { skills: [] }, ["skills"]],
      ["no salary desire", { desiredSalaries: [] }, ["salary_desire"]],
      ["no desired locations", { desiredLocations: [] }, ["locations"]],
      ["no summary", { basics: { name: "Taro Yamada", label: "Backend Engineer" } }, ["summary"]],
      ["no languages", { languages: [] }, ["languages"]],
      ["no education", { education: [] }, ["education"]],
      ["no certificates", { certificates: [] }, ["certificates"]],
    ];
    for (const [label, overrides, expected] of cases) {
      const { gaps, materials } = materialsOf({ ...fullProfile(), ...overrides });
      expect(gaps, label).toEqual(expected);
      // An empty aggregated section never becomes a material — its gap and its ref cannot coexist.
      for (const gapped of expected.filter((kind) =>
        ["languages", "education", "certificates"].includes(kind),
      )) {
        expect(refsOf(materials), `${label} still projects profile:${gapped}`).not.toContain(
          `profile profile:${gapped}`,
        );
      }
    }
  });

  it("emptyAskableSections names the same empty slots, as the sections a chat question may point at", () => {
    const cases: [string, Partial<CandidateProfile>, string[]][] = [
      ["no work history", { work: [] }, ["work"]],
      ["no skills", { skills: [] }, ["skills"]],
      ["no salary desire", { desiredSalaries: [] }, ["desiredSalary"]],
      ["no desired locations", { desiredLocations: [] }, ["desiredLocations"]],
      ["no summary", { basics: { name: "Taro Yamada", label: "Backend Engineer" } }, ["basics"]],
      ["a blank summary", { basics: { name: "Taro Yamada", summary: "  \n " } }, ["basics"]],
      ["no languages", { languages: [] }, ["languages"]],
      ["no education", { education: [] }, ["education"]],
      ["no certificates", { certificates: [] }, ["certificates"]],
    ];
    for (const [label, overrides, expected] of cases) {
      expect(emptyAskableSections({ ...fullProfile(), ...overrides }), label).toEqual(expected);
    }
    expect(emptyAskableSections(fullProfile())).toEqual([]);
    expect(
      emptyAskableSections({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Unnamed" },
      }),
    ).toEqual([
      "work",
      "skills",
      "desiredSalary",
      "desiredLocations",
      "basics",
      "languages",
      "education",
      "certificates",
    ]);
  });

  it("a skills section holding only blank names is empty on both faces — the posting-sourced gap and the askable section agree", () => {
    const blankSkills = { ...fullProfile(), skills: [{ name: "  " }] } as CandidateProfile;
    expect(assessmentGapStands("skills", blankSkills)).toBe(true);
    expect(emptyAskableSections(blankSkills)).toEqual(["skills"]);
    expect(assessmentGapStands("skills", fullProfile())).toBe(false);
  });

  it("emptyAskableSections and the assessment's gaps are one fold — they never disagree", () => {
    const profiles: CandidateProfile[] = [
      fullProfile(),
      { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Unnamed" } },
      { ...fullProfile(), skills: [], certificates: [] },
    ];
    for (const profile of profiles) {
      expect(emptyAskableSections(profile)).toEqual(
        materialsOf(profile).gaps.map((gap) => ASSESSMENT_GAP_SECTIONS[gap]),
      );
    }
  });

  it("a blank-but-present summary is still a gap (whitespace is not material)", () => {
    const { gaps } = materialsOf({
      ...fullProfile(),
      basics: { name: "Taro Yamada", summary: "   \n " },
    });
    expect(gaps).toContain("summary");
  });

  it("an empty profile raises every gap and still projects the posting (a gap never stops the run)", () => {
    const { materials, gaps } = materialsOf({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: { name: "Unnamed" },
    });
    // The widened kinds append after the original five, so the first-gap serve priority is unchanged.
    expect(gaps).toEqual([
      "work_history",
      "skills",
      "salary_desire",
      "locations",
      "summary",
      "languages",
      "education",
      "certificates",
    ]);
    // The skeleton's materials still stand: the assessment runs on the posting alone.
    expect(refsOf(materials)).toContain("posting posting:excerpt");
    expect(refsOf(materials).some((ref) => ref.startsWith("profile"))).toBe(false);
  });

  it("work materials carry department and employmentType exactly when present", () => {
    const profile = fullProfile();
    profile.work = [
      {
        name: "ACME Corp",
        position: "Software Engineer",
        department: "Payments Platform Team",
        employmentType: "FULL_TIME",
        startDate: "2019-04",
        summary: "Designed and operated billing infrastructure.",
        provenance: "provided",
      },
      { name: "Beta Inc", position: "Engineer", provenance: "provided" },
    ];
    const { materials } = materialsOf(profile);
    const textOf = (ref: string) => materials.find((material) => material.ref === ref)?.text;
    // The raw enum value rides as written — deterministic and locale-free.
    expect(textOf("profile:work[0]")).toBe(
      "Software Engineer / ACME Corp / Payments Platform Team / FULL_TIME / 2019-04 / Designed and operated billing infrastructure.",
    );
    // Absent subfields leave no separator behind.
    expect(textOf("profile:work[1]")).toBe("Engineer / Beta Inc");
  });

  it("truncates an oversized aggregate at the per-material ceiling", () => {
    const profile = fullProfile();
    profile.certificates = Array.from({ length: 60 }, (_, index) => ({
      name: `A very long certificate name for testing the section aggregation limit ${index}`,
      issuer: "Certification Association",
      date: "2020-01",
      provenance: "provided" as const,
    }));
    const { materials } = materialsOf(profile);
    const certificates = materials.find((material) => material.ref === "profile:certificates");
    expect(certificates?.text).toHaveLength(ASSESSMENT_MATERIAL_MAX_LENGTH);
    for (const material of materials) {
      expect(material.text.length).toBeLessThanOrEqual(ASSESSMENT_MATERIAL_MAX_LENGTH);
    }
  });

  it("caps the projected work entries so the prompt stays bounded", () => {
    const profile = fullProfile();
    profile.work = Array.from({ length: ASSESSMENT_MAX_WORK_MATERIALS + 3 }, (_, index) => ({
      name: `Employer ${index}`,
      position: "Engineer",
      provenance: "provided" as const,
    }));
    const { materials } = materialsOf(profile);
    expect(materials.filter((material) => material.ref.startsWith("profile:work["))).toHaveLength(
      ASSESSMENT_MAX_WORK_MATERIALS,
    );
  });
});

describe("candidateJobAssessmentPayloadSchema", () => {
  const valid = { gaps: ["skills"] };
  const storedWithDrafts = {
    ...valid,
    applicationDraft: "I would like to apply.",
    replyDraft: null,
  };

  it("accepts the current payload and refuses any comparison on write", () => {
    expect(candidateJobAssessmentPayloadSchema.parse(valid)).toStrictEqual(valid);
    const old = {
      occupation: "match",
      location: "inside_remote",
      salary: "outside",
      workstyle: "no_condition",
    };
    for (const verdicts of [old, null, { occupation: "inside" }]) {
      const stored = { ...valid, verdicts };
      expect(candidateJobAssessmentPayloadSchema.safeParse(stored).success).toBe(false);
      expect(storedCandidateJobAssessmentPayloadSchema.parse(stored)).toStrictEqual(valid);
    }
  });

  it("refuses unknown and retired keys on write and drops them on read", () => {
    for (const stale of [
      { ...valid, extra: 1 },
      { ...valid, conditionVerdict: "fit" },
      { ...valid, claims: [] },
      { ...valid, applicationDraft: null },
      { ...valid, replyDraft: null },
      storedWithDrafts,
    ]) {
      expect(candidateJobAssessmentPayloadSchema.safeParse(stale).success).toBe(false);
      expect(storedCandidateJobAssessmentPayloadSchema.parse(stale)).toStrictEqual(valid);
    }
  });

  it("requires valid gaps on both reads and writes", () => {
    for (const bad of [{}, { gaps: ["portfolio"] }]) {
      expect(candidateJobAssessmentPayloadSchema.safeParse(bad).success).toBe(false);
      expect(storedCandidateJobAssessmentPayloadSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("the read face drops `claims` whatever it holds, and reads a row without the key", () => {
    for (const stored of [valid, { ...valid, claims: [] }, { ...valid, claims: "not a list" }]) {
      expect(storedCandidateJobAssessmentPayloadSchema.parse(stored)).toEqual(valid);
    }
  });

  it("a row written by the retired chat arm still reads — its question record and its chat-sourced observation both drop", () => {
    const stored = {
      ...valid,
      claims: [
        {
          text: "The company expresses interest in payments experience.",
          sourceKind: "conversation_message",
          sourceRef: "conversation_message:0b54f38a-1f27-4b13-9c04-3e6a1d1f2a01",
        },
      ],
      unanswered: [
        {
          kind: "question",
          messageId: "0b54f38a-1f27-4b13-9c04-3e6a1d1f2a01",
          threadId: "9d1c2b3a-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
          sectionId: "desiredSalary",
        },
      ],
    };
    expect(storedCandidateJobAssessmentPayloadSchema.parse(stored)).toEqual({
      ...valid,
      unanswered: [],
    });
  });

  it("carries unanswered facts additively: absence parses (AC1), a requirement record round-trips, an inadmissible record drops", () => {
    expect(candidateJobAssessmentPayloadSchema.parse(valid).unanswered).toBeUndefined();
    const recorded = {
      ...valid,
      unanswered: [
        { kind: "requirement", axis: "skill_proficiency", name: "Go", sectionId: "proficiency" },
      ],
    };
    expect(candidateJobAssessmentPayloadSchema.parse(recorded)).toEqual(recorded);
    // The record vocabulary is enforced element-wise with the seating drop philosophy: a record
    // the CURRENT vocabulary refuses — free text riding a record, or a section spelling
    // retired after the row was written — is dropped in BOTH parse directions (never persisted
    // on write, never a crash on read), while admissible siblings survive.
    expect(
      candidateJobAssessmentPayloadSchema.parse({
        ...valid,
        unanswered: [
          { ...recorded.unanswered[0], text: "What salary would you like?" },
          {
            kind: "requirement",
            axis: "certification",
            name: "IT Fundamentals",
            sectionId: "extras",
          },
          recorded.unanswered[0],
        ],
      }).unanswered,
    ).toEqual([recorded.unanswered[0]]);
  });
});
