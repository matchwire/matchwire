import {
  buildAssessmentMaterials,
  buildProfileMaterials,
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  frameFromProfile,
  JOB_POSTING_VERSION,
  type JobPosting,
  assessJobAgainstFrame,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import {
  ASSESSMENT_RUN_LOCALE,
  assessmentInputDigest,
  briefRevisionInputDigest,
  jobFitInputDigest,
} from "./assessment-digest";

const posting: JobPosting = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "バックエンドエンジニア",
  description: "決済基盤の設計・運用を担うバックエンドエンジニアを募集します。",
  hiringOrganization: { name: "アクメ株式会社" },
  jobLocation: "JP-13",
  remote: "hybrid",
};

const profile = (skills: CandidateProfile["skills"]): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "山田 太郎", label: "Backend Engineer", summary: "決済ドメインで7年。" },
  work: [{ name: "ACME Corp", position: "Software Engineer", provenance: "provided" }],
  skills,
});

const withLanguages = (languages: CandidateProfile["languages"]): CandidateProfile => ({
  ...profile([{ name: "TypeScript", provenance: "provided" }]),
  languages,
});

const bare = () =>
  profile([
    { name: "TypeScript", provenance: "provided" },
    { name: "Go", provenance: "provided" },
  ]);
const withTiers = () =>
  profile([
    { name: "TypeScript", proficiency: { scale: "mw7", level: 6 }, provenance: "provided" },
    { name: "Go", proficiency: { scale: "mw7", level: 4 }, provenance: "provided" },
  ]);

const fitDigestOf = (resume: CandidateProfile) =>
  jobFitInputDigest(
    [{ id: "meet-1", kind: "meet", text: "TypeScriptを実務で深く使える" }],
    buildProfileMaterials(resume, ASSESSMENT_RUN_LOCALE),
    { briefVersion: 1, profileVersion: 1, disclosureLevel: "full" },
    ASSESSMENT_RUN_LOCALE,
  );

const assessmentDigestOf = (resume: CandidateProfile) => {
  const frame = frameFromProfile(resume);
  const { materials, gaps } = buildAssessmentMaterials({
    posting,
    profile: resume,
    frame,
    locale: ASSESSMENT_RUN_LOCALE,
  });
  return assessmentInputDigest(
    materials,
    gaps,
    ASSESSMENT_RUN_LOCALE,
    assessJobAgainstFrame(posting, frame),
    [],
    "conditions",
  );
};

describe("the declared skill tier moves both digests", () => {
  it("the fit report's digest differs when only a skill's tier differs", () => {
    expect(fitDigestOf(bare())).not.toBe(fitDigestOf(withTiers()));
  });

  it("the assessment's digest differs when only a skill's tier differs", () => {
    expect(assessmentDigestOf(bare())).not.toBe(assessmentDigestOf(withTiers()));
  });

  it("two tier-less profiles with the same names digest the same on both lanes", () => {
    expect(fitDigestOf(bare())).toBe(fitDigestOf(bare()));
    expect(assessmentDigestOf(bare())).toBe(assessmentDigestOf(bare()));
  });

  it("a level the editor rounds to the same tier digests the same — the mw7 digit is not read", () => {
    const five = profile([
      { name: "TypeScript", proficiency: { scale: "mw7", level: 5 }, provenance: "provided" },
    ]);
    const six = profile([
      { name: "TypeScript", proficiency: { scale: "mw7", level: 6 }, provenance: "provided" },
    ]);
    expect(fitDigestOf(five)).toBe(fitDigestOf(six));
    expect(assessmentDigestOf(five)).toBe(assessmentDigestOf(six));
  });
});

describe("the declared language rung moves both digests", () => {
  const business = () =>
    withLanguages([{ language: "en", fluency: "business", provenance: "provided" }]);
  const fluent = () =>
    withLanguages([{ language: "en", fluency: "fluent", provenance: "provided" }]);

  it("both digests differ when only a language's rung differs", () => {
    expect(fitDigestOf(business())).not.toBe(fitDigestOf(fluent()));
    expect(assessmentDigestOf(business())).not.toBe(assessmentDigestOf(fluent()));
  });

  it("two language-less profiles digest the same on both lanes", () => {
    expect(fitDigestOf(withLanguages([]))).toBe(fitDigestOf(withLanguages(undefined)));
    expect(assessmentDigestOf(withLanguages([]))).toBe(
      assessmentDigestOf(withLanguages(undefined)),
    );
  });
});

// A locale change should only invalidate the digest when the profile lists a language.
describe("the language's name in the run locale moves both digests once", () => {
  const business = () =>
    withLanguages([{ language: "en", fluency: "business", provenance: "provided" }]);
  // The digests of `business()` on origin/main before this change, when the material named the language
  // in English.
  const FIT_DIGEST_WITH_ENGLISH_NAME =
    "d1f7fb946d8a6a9ec43dbc928c17a9785cc3f3d0016bf1459794e21bb006a7ea";
  const ASSESSMENT_DIGEST_WITH_ENGLISH_NAME =
    "412f2c285b437b8d0211f5efe1031334fc2b8277988220bf01c1154fec05a402";

  // The digests of `withLanguages([])` on origin/main before this change — a language-less profile.
  const FIT_DIGEST_WITHOUT_LANGUAGE =
    "ca4e5e1ed6ba5988881785925ea5f0c1a4279837c9a549c1e50f5a4a7a2a5b19";
  const ASSESSMENT_DIGEST_WITHOUT_LANGUAGE =
    "032f33f24ffbc4c517c18de15f52568def50209f06987ffd73b8ec48b61e9125";

  it("a ja-run profile with a language digests differently from the English-name value", () => {
    expect(ASSESSMENT_RUN_LOCALE).toBe("ja");
    expect(fitDigestOf(business())).not.toBe(FIT_DIGEST_WITH_ENGLISH_NAME);
    expect(assessmentDigestOf(business())).not.toBe(ASSESSMENT_DIGEST_WITH_ENGLISH_NAME);
  });

  it("a profile with no language digests exactly as before on both lanes — no re-read for it", () => {
    expect(fitDigestOf(withLanguages([]))).toBe(FIT_DIGEST_WITHOUT_LANGUAGE);
    expect(assessmentDigestOf(withLanguages([]))).toBe(ASSESSMENT_DIGEST_WITHOUT_LANGUAGE);
  });
});

describe("bounded evidence reads across all kinds and candidacy states with nonempty notes", () => {
  it("the digest pins the (id, time) series", () => {
    const entries = [
      { id: "00000000-0000-4000-8000-0000000000e2", occurredAt: new Date("2026-08-01T00:00:00Z") },
      { id: "00000000-0000-4000-8000-0000000000e1", occurredAt: new Date("2026-07-31T00:00:00Z") },
    ];
    const digest = briefRevisionInputDigest(1, entries, "ja");
    expect(digest).toBe(briefRevisionInputDigest(1, entries, "ja"));
    expect(digest).not.toBe(briefRevisionInputDigest(2, entries, "ja"));
  });
});
