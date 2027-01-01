import {
  canonicalizeJobLocations,
  detectUnansweredRequirements,
  JOB_OCCUPATIONS_CEILING,
  JOB_POSTING_VERSION,
  type JobImportReview,
  type JobPeople,
  type JobPosting,
  jobPostingSchema,
  salaryRangeSchema,
} from "@matchwire/schema";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createRoutesStub } from "react-router";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import {
  assemblePosting,
  dedupeSkillAdditions,
  EMPTY_LANGUAGE_ROW,
  EMPTY_MATERIAL_ROW,
  JobPostingEditor,
  postingDraft,
  type SaveResult,
} from "./job-posting-editor";

/**
 * Draft-to-posting assembly is spread-based and non-destructive. Tests also
 * cover static rendering of occupation,
 * location, remote, applicant-location, currency, and unit controls. Route
 * integration and browser verification cover interactive round trips (ADR-0057).
 */

/** A posting exercising widget-managed AND widgetless fields together. */
const RICH: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "Keep the service reliable",
  occupations: [{ id: "00000000-0000-4000-8000-00000000a001", name: "Site Reliability Engineer" }],
  employmentType: "FULL_TIME",
  hiringOrganization: { name: "Harukawa" },
  jobLocation: "JP-13",
  remote: "hybrid",
  applicantLocation: { type: "countries", countries: ["JP", "US"] },
  // A save must preserve fields that have no editor widget.
  visaSponsorship: {
    available: true,
    detail: "Engineer, Specialist in Humanities, International Services",
  },
  relocationSupport: { available: false },
  sideJobAcceptance: { available: true, detail: "Up to 10 hours per week" },
  contact: {
    phone: "03-1234-5678",
    email: "hr@harukawa.example",
    note: "Direct recruiting contact",
  },
  languageRequirements: [
    { language: "ja", level: "business" },
    { language: "en", level: "conversational", detail: "Reading and writing are sufficient" },
  ],
  educationRequirement: { minLevel: "bachelor", detail: "Computer science major" },
  certificationRequirements: [
    {
      name: "AWS Certified Solutions Architect",
      issuer: "AWS",
      detail: "Equivalent qualifications welcome",
    },
    { name: "PMP", url: "https://example.com/pmp" },
  ],
  baseSalary: { currency: "USD", min: 90_000, max: 120_000, unit: "MONTH" },
  // Flat skills mirror the two axes with required first. Entries also carry
  // form-less fields so the
  // round-trip also proves the per-entry carry-over.
  skills: ["Kubernetes", "Terraform"],
  skillRequirements: [
    { name: "Kubernetes", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
    { name: "Terraform", necessity: "preferred", detail: "Experience operating IaC preferred" },
  ],
  materialRequirements: [
    { kind: "work_history", stage: "match", necessity: "required" },
    { kind: "other", detail: "Reference letter", stage: "interview_passed", necessity: "optional" },
  ],
  laborConditions: { placeOfWork: "Tokyo headquarters", socialInsurance: [] },
});

const MINIMAL: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Accounting staff",
  description: "Monthly close",
  hiringOrganization: { name: "Harukawa" },
});

describe("assemblePosting non-destructive round trip", () => {
  it("reconstructs untouched postings with occupations, visaSponsorship and other fields without widgets byte for byte", () => {
    const assembled = assemblePosting(RICH, postingDraft(RICH));
    // An untouched save is byte-identical up to the work-location
    // canonicalization: the single value folds into a one-entry
    // list and the mirror is re-derived — exactly what the write choke
    // stores, so a no-edit save writes no NEW difference.
    expect(assembled).toEqual(canonicalizeJobLocations(RICH));
    expect(assembled.jobLocations).toEqual(["JP-13"]);
    expect(assembled.jobLocation).toBe("JP-13");
    // Still the canonical contract after the round trip.
    expect(jobPostingSchema.parse(assembled)).toEqual(assembled);
    expect(assembled.occupations).toEqual(RICH.occupations);
  });

  it("a minimal posting round-trips without inventing keys", () => {
    expect(assemblePosting(MINIMAL, postingDraft(MINIMAL))).toEqual(MINIMAL);
  });

  it("sideJobAcceptance edits through the 3-state draft: declare, disclosed no, and clear back to absent", () => {
    const declared = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      sideJobAcceptance: "true",
      sideJobAcceptanceDetail: " Up to 10 hours per week ",
    });
    expect(declared.sideJobAcceptance).toEqual({
      available: true,
      detail: "Up to 10 hours per week",
    });
    const disclosedNo = assemblePosting(declared, {
      ...postingDraft(declared),
      sideJobAcceptance: "false",
      sideJobAcceptanceDetail: "",
    });
    expect(disclosedNo.sideJobAcceptance).toEqual({ available: false });
    const cleared = assemblePosting(disclosedNo, {
      ...postingDraft(disclosedNo),
      sideJobAcceptance: "",
    });
    expect(cleared.sideJobAcceptance).toBeUndefined();
    expect("sideJobAcceptance" in cleared).toBe(false);
  });

  it("contact assembles from three fields: all empty → no key; phone only → { phone }; a note alone still assembles (the server refuses it, not the draft)", () => {
    const draft = postingDraft(RICH);
    expect(draft).toMatchObject({
      contactPhone: "03-1234-5678",
      contactEmail: "hr@harukawa.example",
      contactNote: "Direct recruiting contact",
    });
    const cleared = assemblePosting(RICH, {
      ...draft,
      contactPhone: "",
      contactEmail: " ",
      contactNote: "",
    });
    expect(cleared.contact).toBeUndefined();
    expect("contact" in cleared).toBe(false);

    const phoneOnly = assemblePosting(RICH, {
      ...draft,
      contactPhone: " 03-1234-5678 ",
      contactEmail: "",
      contactNote: "",
    });
    expect(phoneOnly.contact).toEqual({ phone: "03-1234-5678" });

    const noteOnly = assemblePosting(RICH, {
      ...draft,
      contactPhone: "",
      contactEmail: "",
      contactNote: "Recruiter",
    });
    expect(noteOnly.contact).toEqual({ note: "Recruiter" });
    expect(jobPostingSchema.safeParse(noteOnly).success).toBe(false);

    const minimal = assemblePosting(MINIMAL, postingDraft(MINIMAL));
    expect("contact" in minimal).toBe(false);
  });

  it("USD / MONTH salary assembles from the draft state — nothing injects JPY/YEAR", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      salaryCurrency: "USD",
      salaryUnit: "MONTH",
      salaryMin: "8000",
    });
    expect(assembled.baseSalary).toEqual({ currency: "USD", min: 8_000, unit: "MONTH" });
    expect(jobPostingSchema.parse(assembled).baseSalary?.currency).toBe("USD");
  });

  it("an empty draft salary stays absent; defaults come from the schema, not literals", () => {
    const draft = postingDraft(MINIMAL);
    // The select's initial state equals the contract's own field defaults.
    expect(draft.salaryCurrency).toBe(salaryRangeSchema.parse({}).currency);
    expect(draft.salaryUnit).toBe(salaryRangeSchema.parse({}).unit);
    expect(assemblePosting(MINIMAL, draft).baseSalary).toBeUndefined();
  });

  it("jobLocations: the list assembles as the truth and the single mirror follows", () => {
    // Multi-site: no single mirror (a false single value would mislead).
    const multi = assemblePosting(RICH, {
      ...postingDraft(RICH),
      jobLocations: ["JP-13", "JP-27"],
    });
    expect(multi.jobLocations).toEqual(["JP-13", "JP-27"]);
    expect(multi.jobLocation).toBeUndefined();
    // Whole-country entry: same — the mirror stays absent.
    const country = assemblePosting(RICH, { ...postingDraft(RICH), jobLocations: ["JP"] });
    expect(country.jobLocations).toEqual(["JP"]);
    expect(country.jobLocation).toBeUndefined();
    expect(jobPostingSchema.parse(country)).toEqual(country);
  });

  it("clearing the location drops BOTH fields — the stored single value never resurrects", () => {
    const cleared = assemblePosting(RICH, { ...postingDraft(RICH), jobLocations: [] });
    expect("jobLocations" in cleared).toBe(false);
    expect("jobLocation" in cleared).toBe(false);
  });

  it("applicantLocation: anywhere / countries / unset assemble to the contract shapes", () => {
    const draft = postingDraft(MINIMAL);
    expect(
      assemblePosting(MINIMAL, { ...draft, applicantLocationType: "anywhere" }).applicantLocation,
    ).toEqual({ type: "anywhere" });
    expect(
      assemblePosting(MINIMAL, {
        ...draft,
        applicantLocationType: "countries",
        applicantCountries: ["JP"],
      }).applicantLocation,
    ).toEqual({ type: "countries", countries: ["JP"] });
    // countries selected but none chosen yet = still undisclosed (the
    // schema rejects an empty list — absence is the honest state).
    expect(
      assemblePosting(MINIMAL, { ...draft, applicantLocationType: "countries" }).applicantLocation,
    ).toBeUndefined();
  });

  it("a reference that reaches the editor unfilled keeps its number as the chip's text instead of being dropped", () => {
    // A stored reference is the number alone; the loader fills the name, and
    // a posting that ever skips the fill must not lose the occupation on save.
    const number = "00000000-0000-4000-8000-00000000a002";
    const unfilled = { ...RICH, occupations: [...(RICH.occupations ?? []), { id: number }] };
    const draft = postingDraft(unfilled);
    expect(draft.occupations).toEqual([...(RICH.occupations ?? []), { id: number, name: number }]);
    expect(assemblePosting(unfilled, draft).occupations?.map((entry) => entry.id)).toEqual([
      ...(RICH.occupations ?? []).map((entry) => entry.id),
      number,
    ]);
  });

  it("an emptied occupation set saves as absent, never as []", () => {
    const assembled = assemblePosting(RICH, { ...postingDraft(RICH), occupations: [] });
    expect(assembled.occupations).toBeUndefined();
    expect("occupations" in assembled).toBe(false);
  });
});

describe("two skill categories", () => {
  it("two lanes assemble skillRequirements (required first, lane order) + the flat mirror", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      skillsRequired: ["TypeScript", "PostgreSQL"],
      skillsPreferred: ["Terraform"],
    });
    expect(assembled.skillRequirements).toEqual([
      { name: "TypeScript", necessity: "required" },
      { name: "PostgreSQL", necessity: "required" },
      { name: "Terraform", necessity: "preferred" },
    ]);
    expect(assembled.skills).toEqual(["TypeScript", "PostgreSQL", "Terraform"]);
    expect(jobPostingSchema.parse(assembled)).toEqual(assembled);
  });

  it("both lanes empty → skills AND skillRequirements absent (never [])", () => {
    const assembled = assemblePosting(MINIMAL, postingDraft(MINIMAL));
    expect("skills" in assembled).toBe(false);
    expect("skillRequirements" in assembled).toBe(false);
  });

  it("legacy posting (flat skills, no skillRequirements) prefills the REQUIRED lane — the field never opens empty", () => {
    const legacy = jobPostingSchema.parse({
      ...MINIMAL,
      skills: ["Kubernetes", "Terraform"],
    });
    const draft = postingDraft(legacy);
    expect(draft.skillsRequired).toEqual(["Kubernetes", "Terraform"]);
    expect(draft.skillsPreferred).toEqual([]);
    // A no-edit save materializes all-required skillRequirements because the
    // employer saw the opened lane and confirmed it
    // and the mirror keeps the flat list identical.
    const assembled = assemblePosting(legacy, draft);
    expect(assembled.skills).toEqual(["Kubernetes", "Terraform"]);
    expect(assembled.skillRequirements).toEqual([
      { name: "Kubernetes", necessity: "required" },
      { name: "Terraform", necessity: "required" },
    ]);
  });

  it("messy legacy flat skills (duplicates / padding / empties — contract-valid) normalize on flow-in so the next save parses", () => {
    const messy = jobPostingSchema.parse({
      ...MINIMAL,
      skills: ["React", "React", "  Java ", ""],
    });
    const draft = postingDraft(messy);
    expect(draft.skillsRequired).toEqual(["React", "Java"]);
    const assembled = assemblePosting(messy, draft);
    // Without normalization this save would hard-block on the
    // skillRequirements uniqueness / trimmed-nonempty rules.
    expect(jobPostingSchema.parse(assembled).skillRequirements).toEqual([
      { name: "React", necessity: "required" },
      { name: "Java", necessity: "required" },
    ]);
    expect(assembled.skills).toEqual(["React", "Java"]);
  });

  it("skillRequirements-first load: each lane gets its axis in stored order", () => {
    const draft = postingDraft(RICH);
    expect(draft.skillsRequired).toEqual(["Kubernetes"]);
    expect(draft.skillsPreferred).toEqual(["Terraform"]);
  });

  it("preserves minProficiency and detail across a no-edit save and an axis move", () => {
    // No-edit: covered byte-identically by the RICH round-trip above; the
    // axis move re-checks the exact-name lookup across lanes.
    const moved = assemblePosting(RICH, {
      ...postingDraft(RICH),
      skillsRequired: ["Terraform"],
      skillsPreferred: ["Kubernetes"],
    });
    expect(moved.skillRequirements).toEqual([
      { name: "Terraform", necessity: "required", detail: "Experience operating IaC preferred" },
      { name: "Kubernetes", necessity: "preferred", minProficiency: { scale: "mw7", level: 4 } },
    ]);
    expect(moved.skills).toEqual(["Terraform", "Kubernetes"]);
  });

  it("preserves minProficiency and detail through a chip RESPELLING (case / full-width) — the matching fold consumes the floor under the same normalization", () => {
    const respelled = assemblePosting(RICH, {
      ...postingDraft(RICH),
      // Same normalized terms, different spellings: case flip and full-width.
      skillsRequired: ["KUBERNETES"],
      skillsPreferred: ["Ｔｅｒｒａｆｏｒｍ"],
    });
    expect(respelled.skillRequirements).toEqual([
      { name: "KUBERNETES", necessity: "required", minProficiency: { scale: "mw7", level: 4 } },
      {
        name: "Ｔｅｒｒａｆｏｒｍ",
        necessity: "preferred",
        detail: "Experience operating IaC preferred",
      },
    ]);
  });

  it("exact name outranks the normalized fallback: two stored spellings of one term each keep their OWN floor", () => {
    // Stored uniqueness is verbatim-only, so this posting is legal (e.g.
    // written over MCP). A normalized-only lookup would hand BOTH chips the
    // first entry's floor, silently overwriting the second's stated level.
    const doubled = jobPostingSchema.parse({
      ...MINIMAL,
      skillRequirements: [
        { name: "Go", necessity: "required", minProficiency: { scale: "mw7", level: 6 } },
        { name: "GO", necessity: "preferred", minProficiency: { scale: "mw7", level: 2 } },
      ],
    });
    const saved = assemblePosting(doubled, postingDraft(doubled));
    expect(saved.skillRequirements).toEqual([
      { name: "Go", necessity: "required", minProficiency: { scale: "mw7", level: 6 } },
      { name: "GO", necessity: "preferred", minProficiency: { scale: "mw7", level: 2 } },
    ]);
  });

  it("save→load→re-edit round-trip: the assembled posting reopens into the same lanes", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      skillsRequired: ["TypeScript"],
      skillsPreferred: ["Go", "Rust"],
    });
    const reopened = postingDraft(jobPostingSchema.parse(assembled));
    expect(reopened.skillsRequired).toEqual(["TypeScript"]);
    expect(reopened.skillsPreferred).toEqual(["Go", "Rust"]);
    // Second save is a fixed point.
    expect(assemblePosting(assembled, reopened)).toEqual(assembled);
  });
});

describe("two application requirement categories", () => {
  it("settled rows assemble languageRequirements in row order over the closed vocabulary (AC1)", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      languageRequirements: [
        { code: "en", text: "English", level: "business" },
        { code: "ja", text: "Japanese", level: "none" },
      ],
    });
    expect(assembled.languageRequirements).toEqual([
      { language: "en", level: "business" },
      { language: "ja", level: "none" },
    ]);
    expect(jobPostingSchema.parse(assembled)).toEqual(assembled);
  });

  it("unsettled rows (no code / no level) drop; all-unsettled → absent (never [])", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      languageRequirements: [
        { code: "", text: "Eng", level: "business" },
        { code: "en", text: "English", level: "" },
        { code: "ja", text: "Japanese", level: "fluent" },
      ],
    });
    expect(assembled.languageRequirements).toEqual([{ language: "ja", level: "fluent" }]);
    const dropped = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      languageRequirements: [EMPTY_LANGUAGE_ROW],
    });
    expect("languageRequirements" in dropped).toBe(false);
  });

  it("removing every row clears the axis — the stored entries never resurrect (AC1)", () => {
    const cleared = assemblePosting(RICH, { ...postingDraft(RICH), languageRequirements: [] });
    expect("languageRequirements" in cleared).toBe(false);
  });

  it("a level edit preserves the SAME code's form-less detail — and only that code's (AC4)", () => {
    const draft = postingDraft(RICH);
    const edited = assemblePosting(RICH, {
      ...draft,
      languageRequirements: draft.languageRequirements.map((row) =>
        row.code === "en" ? { ...row, level: "business" as const } : row,
      ),
    });
    expect(edited.languageRequirements).toEqual([
      { language: "ja", level: "business" },
      { language: "en", level: "business", detail: "Reading and writing are sufficient" },
    ]);
    expect(jobPostingSchema.parse(edited)).toEqual(edited);
  });

  it("a stored posting opens into rows (code+display name+level) and a no-edit save is a fixed point (AC3)", () => {
    const names: Partial<Record<string, string>> = { ja: "Japanese", en: "English" };
    const draft = postingDraft(RICH, (code) => names[code] ?? code);
    expect(draft.languageRequirements).toEqual([
      { code: "ja", text: "Japanese", level: "business" },
      { code: "en", text: "English", level: "conversational" },
    ]);
    expect(draft.educationLevel).toBe("bachelor");
    // The whole-document round-trip (assembled === RICH) is asserted above;
    // re-editing the reopened draft stays a fixed point.
    const assembled = assemblePosting(RICH, draft);
    expect(assembled.languageRequirements).toEqual(RICH.languageRequirements);
    expect(assemblePosting(assembled, postingDraft(jobPostingSchema.parse(assembled)))).toEqual(
      assembled,
    );
  });

  it("education: set / change / clear — clear leaves the field absent; a change carries the stored detail (AC2, AC4)", () => {
    const set = assemblePosting(MINIMAL, { ...postingDraft(MINIMAL), educationLevel: "master" });
    expect(set.educationRequirement).toEqual({ minLevel: "master" });
    expect(jobPostingSchema.parse(set)).toEqual(set);
    const changed = assemblePosting(RICH, { ...postingDraft(RICH), educationLevel: "doctorate" });
    expect(changed.educationRequirement).toEqual({
      minLevel: "doctorate",
      detail: "Computer science major",
    });
    const cleared = assemblePosting(RICH, { ...postingDraft(RICH), educationLevel: "" });
    expect("educationRequirement" in cleared).toBe(false);
  });

  it("passes the assembled posting to unanswered question detection without generating questions for none (AC6)", () => {
    const posting = jobPostingSchema.parse(
      assemblePosting(MINIMAL, {
        ...postingDraft(MINIMAL),
        languageRequirements: [
          { code: "ja", text: "Japanese", level: "business" },
          { code: "en", text: "English", level: "none" },
        ],
        educationLevel: "bachelor",
      }),
    );
    // Leave languages empty so that the language requirement remains unanswered.
    expect(detectUnansweredRequirements(posting, {}).map((fact) => [fact.axis, fact.name])).toEqual(
      [
        ["language", null],
        ["education", null],
      ],
    );
    // Any entry answers, whatever its level or language (ADR-0160 rule 2).
    expect(
      detectUnansweredRequirements(posting, {
        languages: [{ language: "en", provenance: "provided" }],
        education: [{ institution: "Example University", provenance: "provided" }],
      }),
    ).toEqual([]);
    // A none-only disclosure asks nothing at all.
    const noneOnly = jobPostingSchema.parse(
      assemblePosting(MINIMAL, {
        ...postingDraft(MINIMAL),
        languageRequirements: [{ code: "en", text: "English", level: "none" }],
        educationLevel: "none",
      }),
    );
    expect(detectUnansweredRequirements(noneOnly, {})).toEqual([]);
  });
});

describe("certification requirements", () => {
  it("chips assemble certificationRequirements in lane order; none → absent (never [])", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      certifications: ["IT Fundamentals", "AWS Certified Solutions Architect"],
    });
    expect(assembled.certificationRequirements).toEqual([
      { name: "IT Fundamentals" },
      { name: "AWS Certified Solutions Architect" },
    ]);
    expect(jobPostingSchema.parse(assembled)).toEqual(assembled);
    const empty = assemblePosting(MINIMAL, postingDraft(MINIMAL));
    expect("certificationRequirements" in empty).toBe(false);
  });

  it("removing every chip clears the axis — the stored entries never resurrect", () => {
    const cleared = assemblePosting(RICH, { ...postingDraft(RICH), certifications: [] });
    expect("certificationRequirements" in cleared).toBe(false);
  });

  it("carry-over is non-destructive: a respelling in case/width keeps the stored issuer/url/detail", () => {
    // Exact name keeps its fields; the full-width respelling of PMP still
    // finds the stored entry through the normalized-key fallback.
    const edited = assemblePosting(RICH, {
      ...postingDraft(RICH),
      certifications: ["AWS Certified Solutions Architect", "ＰＭＰ"],
    });
    expect(edited.certificationRequirements).toEqual([
      {
        name: "AWS Certified Solutions Architect",
        issuer: "AWS",
        detail: "Equivalent qualifications welcome",
      },
      { name: "ＰＭＰ", url: "https://example.com/pmp" },
    ]);
    expect(jobPostingSchema.parse(edited)).toEqual(edited);
  });

  it("a stored posting opens into chips and a no-edit save is a fixed point", () => {
    const draft = postingDraft(RICH);
    expect(draft.certifications).toEqual(["AWS Certified Solutions Architect", "PMP"]);
    // The whole-document round-trip (assembled === RICH) is asserted above;
    // re-editing the reopened draft stays a fixed point.
    const assembled = assemblePosting(RICH, draft);
    expect(assemblePosting(assembled, postingDraft(jobPostingSchema.parse(assembled)))).toEqual(
      assembled,
    );
  });
});

describe("dedupeSkillAdditions when populating a lane", () => {
  it("skips normalized matches to existing chips and keeps the first spelling within a batch (AC5)", () => {
    // fillLane hands both lanes' current names as `held`; the full-width
    // respelling of the held "TypeScript" must not land, in-batch duplicates
    // collapse to the first spelling, and blanks drop.
    expect(
      dedupeSkillAdditions(["TypeScript"], ["ｔｙｐｅｓｃｒｉｐｔ", " Rust ", "", "rust", "Go"]),
    ).toEqual(["Rust", "Go"]);
  });

  it("filters only by normalized keys and preserves distinct input verbatim", () => {
    expect(dedupeSkillAdditions([], ["Ｒｅａｃｔ", "TypeScript"])).toEqual([
      "Ｒｅａｃｔ",
      "TypeScript",
    ]);
  });
});

describe("required document row model", () => {
  it("rows assemble materialRequirements in row order; an empty detail is pruned", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      materials: [
        { kind: "resume", detail: "", stage: "match", necessity: "required" },
        {
          kind: "portfolio",
          detail: "Work samples from the last two years",
          stage: "scheduling",
          necessity: "optional",
        },
      ],
    });
    expect(assembled.materialRequirements).toEqual([
      { kind: "resume", stage: "match", necessity: "required" },
      {
        kind: "portfolio",
        detail: "Work samples from the last two years",
        stage: "scheduling",
        necessity: "optional",
      },
    ]);
    expect(jobPostingSchema.parse(assembled)).toEqual(assembled);
  });

  it("no rows → materialRequirements absent (never [])", () => {
    const assembled = assemblePosting(MINIMAL, postingDraft(MINIMAL));
    expect("materialRequirements" in assembled).toBe(false);
  });

  it("a stored declaration opens into rows and a no-edit save round-trips (fixed point)", () => {
    const draft = postingDraft(RICH);
    expect(draft.materials).toEqual([
      { kind: "work_history", detail: "", stage: "match", necessity: "required" },
      {
        kind: "other",
        detail: "Reference letter",
        stage: "interview_passed",
        necessity: "optional",
      },
    ]);
    // The whole-document round-trip (assembled === RICH) is asserted above;
    // re-editing the reopened draft stays a fixed point.
    const assembled = assemblePosting(RICH, draft);
    expect(assemblePosting(assembled, postingDraft(jobPostingSchema.parse(assembled)))).toEqual(
      assembled,
    );
  });

  it("an added row starts from the contract vocabularies' first values", () => {
    expect(EMPTY_MATERIAL_ROW).toEqual({
      kind: "work_history",
      detail: "",
      stage: "match",
      necessity: "required",
    });
  });
});

function expectStoredValuesSelected(markup: string) {
  const kind0 = markup.slice(
    markup.indexOf('data-testid="posting-material-kind-0"'),
    markup.indexOf('data-testid="posting-material-detail-0"'),
  );
  expect(kind0).toMatch(/<option value="work_history" selected="">職務経歴書<\/option>/);
  const row1 = markup.slice(markup.indexOf('data-testid="posting-material-row-1"'));
  expect(row1).toMatch(/<option value="other" selected="">その他<\/option>/);
  expect(row1).toContain('value="Reference letter"');
  expect(row1).toMatch(/<option value="interview_passed" selected="">面接通過後<\/option>/);
  expect(row1).toMatch(/<option value="optional" selected="">任意<\/option>/);
}

describe("rendering the required documents section", () => {
  it("rows render kind/detail/stage/necessity widgets plus add and per-row remove", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-testid="section-materials"');
    expect(markup).toContain(">提出書類<");
    expect(markup).toContain('data-testid="posting-materials"');
    expect(markup).toContain('data-testid="posting-material-kind-0"');
    expect(markup).toContain('data-testid="posting-material-detail-1"');
    expect(markup).toContain('data-testid="posting-material-stage-1"');
    expect(markup).toContain('data-testid="posting-material-necessity-0"');
    expect(markup).toContain('data-testid="posting-material-add"');
    expect(markup).toContain('data-testid="posting-material-remove-0"');
    expect(markup).toContain(">書類を追加</button>");
    // The stored values arrive selected: row 0 work_history/match/required,
    // row 1 other + detail + interview_passed/optional.
    expectStoredValuesSelected(markup);
  });

  it("with no rows the section renders only the add door (no empty list)", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup).toContain('data-testid="section-materials"');
    expect(markup).toContain('data-testid="posting-material-add"');
    expect(markup).not.toContain('data-testid="posting-materials"');
  });

  it("marks details as required only for the other category", () => {
    const markup = renderEditor(RICH);
    const row0 = markup.slice(
      markup.indexOf('data-testid="posting-material-row-0"'),
      markup.indexOf('data-testid="posting-material-row-1"'),
    );
    const row1 = markup.slice(markup.indexOf('data-testid="posting-material-row-1"'));
    expect(row0).not.toContain(">必須</span>");
    const detailLabel1 = row1.slice(0, row1.indexOf('data-testid="posting-material-detail-1"'));
    expect(detailLabel1).toContain(">必須</span>");
  });

  it("server field error at materialRequirements.N.detail renders on ITS row, translated", () => {
    const markup = renderEditor(RICH, false, undefined, {
      result: {
        fieldErrors: [{ path: "materialRequirements.1.detail", message: "Required field." }],
      },
    });
    expect(markup).toContain('data-testid="posting-material-row-1-error"');
    expect(markup).not.toContain('data-testid="posting-material-row-0-error"');
    const row1 = markup.slice(markup.indexOf('data-testid="posting-material-row-1"'));
    expect(row1).toContain("Required field.");
    // Inline on its row AND named in the summary under the section's name (D-215).
    expect(markup.split("Required field.").length - 1).toBe(2);
    expect(markup).toContain("提出書類: Required field.");
  });

  it("whole-list errors (duplicate document) render once at the section head", () => {
    const markup = renderEditor(RICH, false, undefined, {
      result: {
        fieldErrors: [
          {
            path: "materialRequirements",
            message: "Check the form before saving.",
          },
        ],
      },
    });
    expect(markup).toContain('data-testid="posting-materials-error"');
  });
});

describe("rendering application requirements", () => {
  it("stored rows arrive rendered: combobox display text, selected level, selected education, add/remove doors", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-testid="section-requirements"');
    expect(markup).toContain(">応募要件<");
    expect(markup).toContain('data-testid="posting-language-requirements"');
    // Row 0 (ja/business) and row 1 (en/conversational) open with the stored
    // selections; the combobox text is the languages-catalog display name.
    const row0 = markup.slice(
      markup.indexOf('data-testid="posting-language-row-0"'),
      markup.indexOf('data-testid="posting-language-row-1"'),
    );
    expect(row0).toContain('value="日本語"');
    expect(row0).toContain('<option value="business" selected="">ビジネス会話</option>');
    expect(row0).toContain(">仕事の場面で支障がないこと</span>");
    const row1 = markup.slice(markup.indexOf('data-testid="posting-language-row-1"'));
    expect(row1).toContain('value="英語"');
    expect(row1).toContain('<option value="conversational" selected="">日常会話</option>');
    expect(row1).toContain(">日常のやりとりができれば良い</span>");
    expect(markup).toContain('data-testid="posting-language-add"');
    expect(markup).toContain('data-testid="posting-language-remove-0"');
    expect(markup).toContain(">言語を追加</button>");
    const education = markup.slice(markup.indexOf('data-testid="posting-education-level"'));
    expect(education).toContain('<option value="bachelor" selected="">大卒以上</option>');
    expect(education).toContain(">四年制大学の卒業以上</span>");
  });

  it("orders language levels high to low after the placeholder and education in schema order after unset", () => {
    const markup = renderEditor(RICH);
    const level0 = markup.slice(
      markup.indexOf('data-testid="posting-language-level-0"'),
      markup.indexOf('data-testid="posting-language-remove-0"'),
    );
    expect([...level0.matchAll(/<option value="([a-z_]*)"/g)].map((hit) => hit[1])).toEqual([
      "",
      "fluent",
      "business",
      "conversational",
      "basic",
      "none",
    ]);
    const education = markup.slice(
      markup.indexOf('data-testid="posting-education-level"'),
      markup.indexOf('data-testid="section-materials"'),
    );
    expect([...education.matchAll(/<option value="([a-z_]*)"/g)].map((hit) => hit[1])).toEqual([
      "",
      "none",
      "high_school",
      "associate",
      "bachelor",
      "master",
      "doctorate",
    ]);
  });

  it("shows the add action and unset education when no requirements are stored", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup).toContain('data-testid="section-requirements"');
    expect(markup).toContain('data-testid="posting-language-add"');
    expect(markup).not.toContain('data-testid="posting-language-row-0"');
    const education = markup.slice(markup.indexOf('data-testid="posting-education-level"'));
    expect(education).toContain('<option value="" selected="">未設定</option>');
  });

  it("places stored certification chips after education with only a label and combobox when empty", () => {
    const markup = renderEditor(RICH);
    // The lane renders inside the requirements fieldset, after education.
    const lane = markup.slice(markup.indexOf('data-testid="posting-certifications"'));
    expect(markup.indexOf('data-testid="posting-certifications"')).toBeGreaterThan(
      markup.indexOf('data-testid="posting-education-level"'),
    );
    expect(markup.indexOf('data-testid="posting-certifications"')).toBeLessThan(
      markup.indexOf('data-testid="section-materials"'),
    );
    expect(lane).toContain(">資格要件</span>");
    expect(lane).toContain('data-testid="posting-certifications-chips"');
    expect(lane).toContain("AWS Certified Solutions Architect");
    expect(lane).toContain('data-testid="posting-certifications-chip-1"');
    expect(lane).toContain('aria-label="PMPを外す"');

    const empty = renderEditor(MINIMAL);
    const emptyLane = empty.slice(empty.indexOf('data-testid="posting-certifications"'));
    expect(emptyLane).toContain(">資格要件</span>");
    expect(emptyLane).not.toContain('data-testid="posting-certifications-chips"');
    expect(emptyLane).toContain('data-testid="posting-certifications-input"');
  });

  it("server field errors land inline: the unique refine at the list slot, minLevel at the select (AC5)", () => {
    const markup = renderEditor(RICH, false, undefined, {
      result: {
        fieldErrors: [
          { path: "languageRequirements", message: "Duplicate language." },
          { path: "educationRequirement.minLevel", message: "Select an option." },
        ],
      },
    });
    expect(markup).toContain('data-testid="posting-language-requirements-error"');
    expect(markup).toContain('data-testid="posting-education-level-error"');
    // Inline at the widget AND named in the summary (D-215): the summary is
    // the list, the widget is the place.
    expect(markup.split("Duplicate language.").length - 1).toBe(2);
    expect(markup.split("Select an option.").length - 1).toBe(2);
    expect(markup).toContain("言語要件: Duplicate language.");
    expect(markup).toContain("学歴要件: Select an option.");
  });
});

describe("associating the job description label (D-215)", () => {
  it("AC10: names the textarea with a visible required job description label and no aria-label", () => {
    const markup = renderEditor(MINIMAL);
    const textarea =
      markup.match(/<textarea[^>]*data-testid="md-editor-textarea"[^>]*>/)?.[0] ?? "";
    expect(textarea).not.toBe("");
    expect(textarea).not.toContain("aria-label");
    const id = textarea.match(/\sid="([^"]+)"/)?.[1];
    expect(id).toBeDefined();
    expect(markup).toMatch(
      new RegExp(`<label for="${id}"[^>]*>業務内容 <span[^>]*>必須</span></label>`),
    );
    expect(textarea).not.toContain("aria-describedby");
  });

  it("AC10: with a description error the textarea describes itself with the posting-description-error box", () => {
    const markup = renderEditor(MINIMAL, false, undefined, {
      result: { fieldErrors: [{ path: "description", message: "Required field." }] },
    });
    const textarea =
      markup.match(/<textarea[^>]*data-testid="md-editor-textarea"[^>]*>/)?.[0] ?? "";
    const describedBy = textarea.match(/aria-describedby="([^"]+)"/)?.[1];
    expect(describedBy).toBeDefined();
    expect(textarea).toContain('aria-invalid="true"');
    expect(markup).toMatch(
      new RegExp(
        `<span id="${describedBy}" role="alert"[^>]*data-testid="posting-description-error"`,
      ),
    );
    expect(markup).toContain("業務内容: Required field.");
  });
});

function renderEditor(
  posting: JobPosting,
  published = false,
  jobId: string | null = "00000000-0000-0000-0000-000000000001",
  options: {
    version?: number | null;
    organizationName?: string;
    result?: SaveResult;
    people?: JobPeople;
  } = {},
): string {
  // useSubmit/useNavigation/useFetcher need a data router — stub the route.
  const Stub = createRoutesStub([
    {
      path: "/jobs/x",
      Component: () => (
        <JobPostingEditor
          initialPosting={posting}
          version={options.version === undefined ? 1 : options.version}
          result={options.result}
          jobId={jobId}
          published={published}
          viewerPersonId="00000000-0000-4000-8000-000000000001"
          initialPeople={
            options.people ?? {
              owners: [
                { personId: "00000000-0000-0000-0000-0000000000aa", name: "Hajime Hoshino" },
              ],
              interviewers: [],
            }
          }
          tellFilled={0}
          organizationName={options.organizationName ?? "Harukawa"}
          companyIntro={null}
          memberOptions={[
            {
              personId: "00000000-0000-0000-0000-0000000000aa",
              name: "Hajime Hoshino",
              avatarUrl: "https://signed.example/avatars/hoshino/display.jpg",
            },
            {
              personId: "00000000-0000-0000-0000-0000000000ab",
              name: "Minoru Sato",
              avatarUrl: null,
            },
          ]}
        />
      ),
    },
    // Static rendering never fetches this consequence count, but the stub keeps
    // the route target valid.
    { path: "/candidates/count", loader: () => ({ count: 0 }) },
  ]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={jaTestInstance()}>
      <Stub initialEntries={["/jobs/x"]} />
    </I18nextProvider>,
  );
}

describe("three tell row states", () => {
  it("shows only an after-publication chip without a link for unsaved jobs (jobId=null)", () => {
    const markup = renderEditor(MINIMAL, false, null);
    expect(markup).toContain("公開のあとで書けます");
    expect(markup).not.toContain('data-testid="tell-link"');
  });

  it("shows an empty status and tell link instead of afterPublish for saved unpublished jobs", () => {
    const markup = renderEditor(MINIMAL, false);
    expect(markup).toContain('data-testid="tell-link"');
    expect(markup).toContain("まだ空");
    expect(markup).toContain("伝える");
    expect(markup).toContain("/jobs/00000000-0000-0000-0000-000000000001/tell");
    expect(markup).not.toContain("公開のあとで書けます");
  });

  it("wraps unsaved chips within the row and keeps saved chips on one line", () => {
    const tellState = (markup: string) =>
      (/<span[^>]*data-testid="tell-state"[^>]*>/.exec(markup)?.[0] ?? "")
        .match(/class="([^"]*)"/)?.[1]
        ?.split(/\s+/) ?? [];
    const unsaved = tellState(renderEditor(MINIMAL, false, null));
    expect(unsaved).toEqual(expect.arrayContaining(["max-w-full", "whitespace-normal", "mt-1.5"]));
    expect(unsaved).not.toContain("whitespace-nowrap");
    for (const published of [false, true]) {
      const saved = tellState(renderEditor(MINIMAL, published));
      expect(saved).toContain("whitespace-nowrap");
      expect(saved).not.toContain("whitespace-normal");
      expect(saved).not.toContain("max-w-full");
    }
  });

  it("keeps hover:underline on tell-link with a coarse pointer target (D-212)", () => {
    const markup = renderEditor(MINIMAL, true);
    const anchor = /<a[^>]*data-testid="tell-link"[^>]*>/.exec(markup)?.[0] ?? "";
    expect(anchor).toMatch(/class="[^"]*\bhover:underline\b/);
    expect(anchor).toMatch(/class="[^"]*\bcoarse-hit-target\b/);
    expect(anchor).not.toMatch(/class="[^"]*\binline-link\b/);
  });

  it("preserves the status chip and link for published jobs", () => {
    const markup = renderEditor(MINIMAL, true);
    expect(markup).toContain('data-testid="tell-link"');
    expect(markup).toContain("まだ空");
    expect(markup).not.toContain("公開のあとで書けます");
  });
});

function expectNoNumericMaximum(markup: string) {
  const note = markup.match(
    /<p[^>]*data-testid="posting-occupations-ceiling-note"[^>]*>[^<]*<\/p>/,
  )?.[0];
  expect(note).toBeDefined();
  expect(note).not.toContain("上限");
  expect(note).not.toContain("最大");
  expect(note).not.toContain(String(JOB_OCCUPATIONS_CEILING));
}

function expectFourSectionInserts(markup: string) {
  for (const section of ["事業とプロダクト", "チームについて", "選考の進み方", "待遇と制度"]) {
    expect(markup).toContain(section);
  }
  const suggestionCount = markup.split('data-testid="md-section-suggestion"').length - 1;
  expect(suggestionCount).toBe(4);
}

describe("JobPostingEditor widgets", () => {
  it("shows Tokyo as a chip with two-tier selectors for JP-13 in LocationPicker", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-testid="posting-job-locations"');
    expect(markup).toContain('data-testid="posting-job-locations-chips"');
    expect(markup).toContain('data-testid="posting-job-locations-chip-JP-13"');
    expect(markup).toContain("東京都");
    expect(markup).toContain('data-testid="posting-job-locations-country"');
    // The country tier opens on the stored entry's country (JP), so the
    // region tier and add-whole hand render immediately.
    expect(markup).toContain('data-testid="posting-job-locations-region"');
    expect(markup).toContain('data-testid="posting-job-locations-add-whole"');
    expect(markup).toContain('<optgroup label="関東">');
  });

  it("shows removable chips for each location and indicates country-wide coverage", () => {
    const posting = jobPostingSchema.parse({
      ...MINIMAL,
      jobLocations: ["JP-13", "JP-27", "US"],
    });
    const markup = renderEditor(posting);
    expect(markup).toContain('data-testid="posting-job-locations-chip-JP-13"');
    expect(markup).toContain('data-testid="posting-job-locations-chip-JP-27"');
    expect(markup).toContain('data-testid="posting-job-locations-chip-US"');
    expect(markup).toContain('data-testid="posting-job-locations-remove-JP-27"');
    expect(markup).toContain("アメリカ（全体）");
  });

  it("a stored out-of-market entry (GB-ENG) still renders as a removable chip — no dead end", () => {
    const markup = renderEditor(jobPostingSchema.parse({ ...MINIMAL, jobLocations: ["GB-ENG"] }));
    expect(markup).toContain('data-testid="posting-job-locations-chip-GB-ENG"');
    expect(markup).toContain('data-testid="posting-job-locations-remove-GB-ENG"');
  });

  it("shows occupation chips without inferred badges and puts typeahead in basic information", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-testid="posting-occupations"');
    expect(markup).toContain("Site Reliability Engineer");
    expect(markup).not.toContain("推定");
    // Nor under another word: from the field's label to its search box, the
    // text is the chip and the chip's remove hand. Goes with D-070, in the
    // pull request that supersedes it.
    const searchBox = markup.indexOf("<input", markup.indexOf('data-testid="posting-occupations"'));
    expect(
      markup.slice(0, searchBox).replace(/<[^>]*>/g, ""),
      "a mark of where an occupation came from is retired (D-070)",
    ).toMatch(/職種Site Reliability Engineer外す$/);
  });

  it("disables occupation input at the limit and links the explanation with aria-describedby", () => {
    const posting = jobPostingSchema.parse({
      ...MINIMAL,
      occupations: Array.from({ length: JOB_OCCUPATIONS_CEILING }, (_, index) => ({
        id: `00000000-0000-4000-8000-00000000000${index}`,
        name: `Occupation ${index}`,
      })),
    });
    const markup = renderEditor(posting);
    expect(markup).toContain('data-testid="posting-occupations-ceiling-note"');
    expect(markup).toContain("これ以上は追加できません。追加するには、いずれかを外してください。");
    // The note is the input's accessible description — silent disabling is the bug this guards.
    const noteId = markup.match(
      /<p id="([^"]+)" data-testid="posting-occupations-ceiling-note"/,
    )?.[1];
    expect(noteId).toBeDefined();
    expect(markup).toContain(`aria-describedby="${noteId}"`);
    const input = markup.match(/<input[^>]*data-testid="posting-occupations-input"[^>]*>/)?.[0];
    expect(input).toContain('disabled=""');
    // Explain the reason without advertising a numeric maximum or "limit".
    expectNoNumericMaximum(markup);
  });

  it("holds the occupation search without a limit note while loading", () => {
    const markup = renderEditor(RICH);
    expect(markup).not.toContain('data-testid="posting-occupations-ceiling-note"');
    const input = markup.match(/<input[^>]*data-testid="posting-occupations-input"[^>]*>/)?.[0];
    expect(input).toBeDefined();
    expect(input).toContain('disabled=""');
  });

  it("shows the salary legend with USD and MONTH selected and omits JPY/YEAR guidance", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain(">給与<");
    expect(markup).not.toContain("給与（年収, JPY）");
    expect(markup).toMatch(/<option value="USD"[^>]*selected/);
    expect(markup).toMatch(/<option value="MONTH"[^>]*selected/);
  });

  it("offers four market currencies and prepends stored EUR for compatibility", () => {
    const currencySelectOf = (markup: string): string => {
      const select = markup.match(
        /<select[^>]*data-testid="posting-salary-currency"[\s\S]*?<\/select>/,
      )?.[0];
      if (select === undefined) throw new Error("currency select not rendered");
      return select;
    };
    const market = currencySelectOf(renderEditor(RICH));
    expect(market.match(/<option /g)).toHaveLength(4);
    expect(market).toContain("TWD（新台湾ドル）");

    const legacyPosting = jobPostingSchema.parse({
      ...MINIMAL,
      baseSalary: { currency: "EUR", min: 50000, max: 70000, unit: "YEAR" },
    });
    const legacy = currencySelectOf(renderEditor(legacyPosting));
    expect(legacy.match(/<option /g)).toHaveLength(5);
    expect(legacy).toMatch(/<option value="EUR"[^>]*selected[^>]*>EUR<\/option>/);
    expect(legacy.indexOf('value="EUR"')).toBeLessThan(legacy.indexOf('value="CNY"'));
  });

  it("shows a six-step office attendance range and country chips for applicantLocation", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-testid="posting-office-frequency"');
    expect(markup).toMatch(/<option value="countries"[^>]*selected/);
    expect(markup).toContain('data-testid="posting-applicant-countries"');
    expect(markup).toMatch(/data-testid="posting-applicant-countries-name-JP">日本</);
    expect(markup).toMatch(/data-testid="posting-applicant-countries-name-US">アメリカ</);
    // Country-granularity chips use bare names — never the whole-country
    // qualifier (that spelling belongs to the work-location picker).
    expect(markup).not.toMatch(/posting-applicant-countries-name-\w\w">[^<]*（全体）/);
  });

  it("renders the job description in MdEditor", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-testid="md-editor-textarea"');
    // The four fixed section inserts — and no free-form section-name UI.
    expectFourSectionInserts(markup);
  });

  it("starts staff and interviewer chips with a personChip photo or initial and preserves removal", () => {
    const markup = renderEditor(MINIMAL, false, "00000000-0000-0000-0000-000000000001", {
      people: {
        owners: [{ personId: "00000000-0000-0000-0000-0000000000aa", name: "Hajime Hoshino" }],
        interviewers: [{ personId: "00000000-0000-0000-0000-0000000000ab", name: "Minoru Sato" }],
      },
    });
    const row = (testId: string) => {
      const at = markup.indexOf(`data-testid="${testId}"`);
      return markup.slice(at, markup.indexOf("</ul>", at));
    };
    const owners = row("people-owners");
    expect(owners).toContain('src="https://signed.example/avatars/hoshino/display.jpg"');
    expect(owners).not.toContain('data-testid="person-chip-initial"');
    expect(owners).toContain("Hajime Hoshino");
    // The sole owner is not removable (minOne); the interviewer is.
    expect(owners).not.toContain('data-testid="people-owners-remove-0"');
    const interviewers = row("people-interviewers");
    expect(interviewers).toContain('data-testid="person-chip-initial"');
    expect(interviewers).toContain(">M<");
    expect(interviewers).not.toContain('data-testid="person-chip-image"');
    expect(interviewers).toContain('data-testid="people-interviewers-remove-0"');
    expect(interviewers).toContain('aria-label="Minoru Satoを外す"');
    // The × is the shared ChipRemoveButton: it wears the coarse hit box itself,
    // reads “× Remove” (D-234), and the avatar chip keeps its pl-1 and gains pr-1
    // only when removable (D-209).
    expect(interviewers).toMatch(
      /<button type="button" class="coarse-hit-target inline-flex h-4 [^"]*" aria-label="Minoru Satoを外す" data-testid="people-interviewers-remove-0"><svg[^>]*>.*?<\/svg>外す<\/button>/,
    );
    expect(interviewers).toContain(" pr-1 pl-1");
    // D-310: the chip folds and the name folds anywhere inside its own element
    // (the × keeps itself whole: its classes are the part's, D-351).
    expect(owners).toContain(
      '<span class="wrap-anywhere" data-testid="people-owners-name-0">Hajime Hoshino</span>',
    );
    expect(interviewers).toContain(
      '<span class="wrap-anywhere" data-testid="people-interviewers-name-0">Minoru Sato</span>',
    );
    expect(interviewers).toMatch(
      /<span class="[^"]*max-w-full whitespace-normal[^"]*"><span aria-hidden="true"/,
    );
    expect(owners).not.toContain("whitespace-nowrap");
    expect(owners).toContain(' pl-1"');
    expect(owners).not.toContain("coarse-hit-target");
  });

  it("shows job participants, delegation and the outcomes rail together", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup).toContain("判断が誰の番かは、ここから決まります。");
    expect(markup).toContain('data-testid="people-owners"');
    expect(markup).toContain('data-testid="section-delegation"');
    // Saved tell rows retain status and navigation before and after publication.
    expect(markup).toContain('data-testid="tell-link"');
    expect(markup).not.toContain("公開のあとで書けます");
    expect(markup).toContain('data-testid="publish-check-card"');
    expect(markup).toContain('data-testid="fit-count-card"');
    expect(markup).toContain("求人票の形で見る");
    expect(markup).toContain("公開する");
  });

  it("converts 8,000,000 yen to 800 units of ten thousand in the JPY/YEAR editor", () => {
    const jpy = jobPostingSchema.parse({
      ...MINIMAL,
      baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
    });
    const markup = renderEditor(jpy);
    expect(markup).toContain('data-testid="posting-salary-man-yen-note"');
    expect(markup).toMatch(/data-testid="posting-salary-min"[^>]*value="800"/);
    expect(markup).toMatch(/data-testid="posting-salary-max"[^>]*value="1400"/);
  });

  it("activates annual pay for projected monthly and foreign amounts but not hourly pay", () => {
    const salaryOnly = (baseSalary: JobPosting["baseSalary"]) =>
      renderEditor(jobPostingSchema.parse({ ...MINIMAL, baseSalary }));
    expect(salaryOnly({ currency: "JPY", min: 500_000, max: 800_000, unit: "MONTH" })).toContain(
      "年収で数えています。",
    );
    expect(salaryOnly({ currency: "USD", min: 100_000, max: 150_000, unit: "YEAR" })).toContain(
      "年収で数えています。",
    );
    expect(salaryOnly({ currency: "JPY", min: 2_000, max: 3_000, unit: "HOUR" })).toContain(
      "条件が未入力のため、全候補者を数えています。",
    );
  });

  it("activates location for JP-13 but not unrestricted fully remote work", () => {
    const located = jobPostingSchema.parse({ ...MINIMAL, jobLocations: ["JP-13"] });
    expect(renderEditor(located)).toContain("勤務地で数えています。");
    // The stored legacy remote passes through while the range widget is
    // unset (the same derivation assemblePosting applies), so the anywhere
    // gate darkens the chip together with the dropped request axis.
    const anywhere = jobPostingSchema.parse({
      ...MINIMAL,
      jobLocations: ["JP-13"],
      remote: "full",
      applicantLocation: { type: "anywhere" },
    });
    expect(renderEditor(anywhere)).toContain("条件が未入力のため、全候補者を数えています。");
  });

  it("uses separate required and preferred skill chip inputs instead of a comma-separated field", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-testid="posting-skills-required"');
    expect(markup).toContain('data-testid="posting-skills-preferred"');
    expect(markup).toContain(">必須スキル<");
    expect(markup).toContain(">歓迎スキル<");
    expect(markup).toMatch(/data-testid="posting-skills-required-chip-0"[^>]*>Kubernetes</);
    expect(markup).toMatch(/data-testid="posting-skills-preferred-chip-0"[^>]*>Terraform</);
    expect(markup).toContain('data-testid="posting-skills-required-input"');
    expect(markup).toContain('data-testid="posting-skills-preferred-input"');
    // A comma-separated single field would collapse the two axes.
    expect(markup).not.toContain('data-testid="posting-skills"');
    expect(markup).not.toContain("カンマ区切り");
  });

  it("uses ChipRemoveButton with visible Remove and a coarse target while preserving test ID and accessible name (D-209, D-234, AC2/AC3)", () => {
    const markup = renderEditor(RICH);
    expect(markup).toMatch(
      /<button type="button" class="coarse-hit-target inline-flex h-4 [^"]*" aria-label="Kubernetesを外す" data-testid="posting-skills-required-remove-0"><svg[^>]*>.*?<\/svg>外す<\/button>/,
    );
    expect(markup).toMatch(
      /<button type="button" class="coarse-hit-target inline-flex h-4 [^"]*" aria-label="Terraformを外す" data-testid="posting-skills-preferred-remove-0"><svg[^>]*>.*?<\/svg>外す<\/button>/,
    );
    expect(markup).not.toContain("inline-flex size-4");
  });

  it("defaults LocationPicker to JP with applicantLocation unset and no office range selected", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup).toContain('data-testid="posting-office-frequency"');
    expect(markup).toContain('data-testid="posting-applicant-location"');
    expect(markup).not.toContain('data-testid="posting-applicant-countries"');
    // Country tier defaults to JP → the region select renders; no chips yet.
    expect(markup).toContain('data-testid="posting-job-locations-region"');
    expect(markup).not.toContain('data-testid="posting-job-locations-chips"');
  });
});

describe("officeFrequency and remote mirror", () => {
  it("a range assembles into officeFrequency AND mirrors remote through the ONE mapping", () => {
    const assembled = assemblePosting(MINIMAL, {
      ...postingDraft(MINIMAL),
      officeFrequency: { min: "office_monthly", max: "office_3_4_days" },
    });
    expect(assembled.officeFrequency).toEqual({ min: "office_monthly", max: "office_3_4_days" });
    expect(assembled.remote).toBe("hybrid");
    expect(jobPostingSchema.parse(assembled)).toEqual(assembled);
  });

  it("an office-leaning range (⑤–⑥) mirrors to none; a remote range (①–②) to full", () => {
    const draft = postingDraft(MINIMAL);
    expect(
      assemblePosting(MINIMAL, {
        ...draft,
        officeFrequency: { min: "office_daily_remote_ok", max: "office_daily" },
      }).remote,
    ).toBe("none");
    expect(
      assemblePosting(MINIMAL, {
        ...draft,
        officeFrequency: { min: "remote_only", max: "office_monthly" },
      }).remote,
    ).toBe("full");
  });

  it("preserves legacy remote settings when saving without a range", () => {
    // RICH stores remote:"hybrid" and no officeFrequency — an untouched save
    // keeps both exactly (the round-trip test asserts full equality; this
    // pins the two keys by name).
    const assembled = assemblePosting(RICH, postingDraft(RICH));
    expect(assembled.remote).toBe("hybrid");
    expect("officeFrequency" in assembled).toBe(false);
  });

  it("clearing the range drops officeFrequency while keeping the legacy remote", () => {
    const withRange = jobPostingSchema.parse({
      ...MINIMAL,
      remote: "none",
      officeFrequency: { min: "office_daily", max: "office_daily" },
    });
    const draft = postingDraft(withRange);
    expect(draft.officeFrequency).toEqual({ min: "office_daily", max: "office_daily" });
    const cleared = assemblePosting(withRange, { ...draft, officeFrequency: undefined });
    expect("officeFrequency" in cleared).toBe(false);
    expect(cleared.remote).toBe("none");
  });

  it("a stored range round-trips through the draft unchanged (fixed point)", () => {
    const withRange = jobPostingSchema.parse({
      ...MINIMAL,
      remote: "hybrid",
      officeFrequency: { min: "office_1_2_days", max: "office_3_4_days" },
    });
    expect(assemblePosting(withRange, postingDraft(withRange))).toEqual(withRange);
  });
});

describe("import review panel", () => {
  const sourceMeta = {
    sourceId: "00000000-0000-0000-0000-0000000000d1",
    sourceLabel: "https://example.com/jd",
  };
  const review: JobImportReview = {
    publicFacts: [
      {
        ...sourceMeta,
        entryKey: "description",
        field: "description",
        value: "### Business and product\nWe simplify month-end closing.",
      },
      {
        ...sourceMeta,
        entryKey: "skills:required",
        field: "skillsRequired",
        value: ["Experience closing monthly accounts independently"],
      },
    ],
    briefMaterials: [
      {
        ...sourceMeta,
        entryKey: "brief:meetCriteria",
        field: "meetCriteria",
        value: "Always meet applicants who handled monthly closing independently",
        mode: "fill",
      },
    ],
    openQuestions: [
      {
        ...sourceMeta,
        entryKey: "question:How often can I work remotely?",
        text: "How often can I work remotely?",
      },
    ],
    conflicts: [],
    summary: { publicFacts: 2, briefMaterials: 1, openQuestions: 1, conflicts: 0 },
  };

  function renderWithImports(posting: JobPosting, current: JobImportReview = review): string {
    const Stub = createRoutesStub([
      {
        path: "/jobs/x",
        Component: () => (
          <JobPostingEditor
            initialPosting={posting}
            version={1}
            result={undefined}
            jobId="00000000-0000-0000-0000-000000000001"
            published={false}
            viewerPersonId="00000000-0000-4000-8000-000000000001"
            initialPeople={{
              owners: [
                { personId: "00000000-0000-0000-0000-0000000000aa", name: "Hajime Hoshino" },
              ],
              interviewers: [],
            }}
            tellFilled={0}
            organizationName="Harukawa"
            companyIntro={null}
            memberOptions={[]}
            importRail={<div data-testid="rail-probe" />}
            importReview={current}
            onResolveImport={() => {}}
          />
        ),
      },
      { path: "/candidates/count", loader: () => ({ count: 0 }) },
    ]);
    return renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/jobs/x"]} />
      </I18nextProvider>,
    );
  }

  // An empty description is contract-invalid, but this component fixture
  // intentionally exercises only the client live-empty rendering branch.
  const emptyFields = { ...MINIMAL, description: " " } as JobPosting;

  it("places the rail before the main form in the DOM with the panel directly below the rail", () => {
    const markup = renderWithImports(emptyFields);
    const rail = markup.indexOf('data-testid="brief-import-rail-slot"');
    const probe = markup.indexOf('data-testid="rail-probe"');
    const panel = markup.indexOf('data-testid="brief-import-review"');
    const form = markup.indexOf('data-testid="section-basics"');
    const railColumn = markup.indexOf('data-testid="publish-check-card"');
    expect(rail).toBeGreaterThan(-1);
    expect(probe).toBeLessThan(panel);
    expect(rail).toBeLessThan(form);
    expect(rail).toBeLessThan(railColumn);
  });

  it("shows empty-field public facts with Markdown, source and three actions for descriptions and two for skills", () => {
    const markup = renderWithImports(emptyFields);
    expect(markup).toContain('data-testid="review-fact-description"');
    // Markdown is rendered as a preview; a level-three heading becomes `<h3>`.
    expect(markup).toContain("Business and product</h3>");
    expect(markup).toContain("出典: https://example.com/jd");
    expect(markup).toContain('data-testid="import-apply-description"');
    expect(markup).toContain('data-testid="import-edit-description"');
    expect(markup).toContain('data-testid="import-dismiss-description"');
    // Skill facts support only accept or dismiss, never edit-and-apply.
    expect(markup).toContain('data-testid="review-fact-skills:required"');
    expect(markup).toContain('data-testid="import-apply-skills:required"');
    expect(markup).not.toContain('data-testid="import-edit-skills:required"');
  });

  it("hides public facts for populated fields while keeping evidence and unresolved items", () => {
    const filled = jobPostingSchema.parse({
      ...MINIMAL,
      skillRequirements: [{ name: "Monthly close", necessity: "required" }],
      skills: ["Monthly close"],
    });
    const markup = renderWithImports(filled);
    expect(markup).not.toContain('data-testid="review-fact-description"');
    expect(markup).not.toContain('data-testid="review-fact-skills:required"');
    expect(markup).toContain('data-testid="review-material-brief:meetCriteria"');
    expect(markup).toContain(
      'data-testid="review-question-question:How often can I work remotely?"',
    );
  });

  it("disables applying prohibited criteria with a note, allowing dismissal without affecting valid neighbors (ADR-0146)", () => {
    // The whole `<button …>` tag around one testid, so the disabled
    // attribute is judged on the right control regardless of attribute order.
    const buttonTag = (markup: string, testId: string): string => {
      const at = markup.indexOf(`data-testid="${testId}"`);
      expect(at).toBeGreaterThan(-1);
      return markup.slice(markup.lastIndexOf("<button", at), markup.indexOf(">", at));
    };
    const markup = renderWithImports(emptyFields, {
      publicFacts: [],
      briefMaterials: [
        {
          ...sourceMeta,
          entryKey: "brief:declineCriteria",
          field: "declineCriteria",
          value: "Decline candidates under 36",
          mode: "fill",
          prohibited: [
            {
              field: "declineCriteria",
              entryId: "age-under-en",
              category: "age",
              expression: "under 36",
            },
          ],
        },
        {
          ...sourceMeta,
          entryKey: "brief:meetCriteria",
          field: "meetCriteria",
          value: "Always meet applicants who handled monthly closing independently",
          mode: "fill",
        },
      ],
      openQuestions: [
        {
          ...sourceMeta,
          entryKey: "question:Does nationality matter?",
          text: "Does nationality matter?",
          prohibited: [
            {
              field: "meetCriteria",
              entryId: "nationality-en",
              category: "nationality_ethnicity",
              expression: "nationality",
            },
          ],
        },
      ],
      conflicts: [],
      summary: { publicFacts: 0, briefMaterials: 2, openQuestions: 1, conflicts: 0 },
    });
    // The note quotes the flagged expression in the save refusal's vocabulary.
    expect(markup).toContain('data-testid="review-prohibited-brief:declineCriteria"');
    expect(markup).toContain("使ってはいけない基準の「under 36」が含まれるため反映できません。");
    expect(markup).toContain("「under 36」");
    // Apply is structurally unavailable; Exclude stays live.
    expect(buttonTag(markup, "import-apply-brief:declineCriteria")).toContain('disabled=""');
    expect(buttonTag(markup, "import-dismiss-brief:declineCriteria")).not.toContain('disabled=""');
    // The clean sibling keeps its apply and carries no note.
    expect(buttonTag(markup, "import-apply-brief:meetCriteria")).not.toContain('disabled=""');
    expect(markup).not.toContain('data-testid="review-prohibited-brief:meetCriteria"');
    // A prohibited open question gets the same treatment.
    expect(markup).toContain('data-testid="review-prohibited-question:Does nationality matter?"');
    expect(buttonTag(markup, "import-apply-question:Does nationality matter?")).toContain(
      'disabled=""',
    );
  });

  it("shows EmptyState without imports or after consuming them all", () => {
    const markup = renderWithImports(emptyFields, {
      publicFacts: [],
      briefMaterials: [],
      openQuestions: [],
      conflicts: [],
      summary: { publicFacts: 0, briefMaterials: 0, openQuestions: 0, conflicts: 0 },
    });
    expect(markup).toContain('data-testid="brief-import-review-empty"');
  });
});

/**
 * The description MdEditor carries both rewrite
 * hands on the closed-vocabulary field id `job.description`, POSTing to this
 * job's own brief action. A NEW posting (jobId=null) has no brief action to
 * POST to yet, so the hands are structurally absent. Payloads live in
 * rewrite-parts.test.ts; the route seam in job-brief.integration.test.ts.
 */
describe("polishing and rewriting job descriptions with instructions", () => {
  it("shows polish and instructions for job.description on existing jobs", () => {
    const markup = renderEditor(RICH);
    expect(markup).toContain('data-rewrite-field="job.description"');
    expect(markup).toContain('data-testid="posting-description-rewrite-beautify"');
    expect(markup).toContain('data-testid="posting-description-rewrite-instruction"');
    expect(markup).toContain('data-testid="posting-description-rewrite-run"');
    expect(markup).toContain('aria-label="matchwireに文章を整えてもらう"');
    // Rewrite execution needs an instruction, while the existing field value
    // keeps the rewrite control itself available.
    expect(markup).toMatch(
      /<button[^>]*" disabled=""[^>]*data-testid="posting-description-rewrite-run"/,
    );
    expect(markup).not.toMatch(
      /<button[^>]*" disabled=""[^>]*data-testid="posting-description-rewrite-beautify"/,
    );
  });

  it("omits actions for new jobs without a POST destination (jobId=null)", () => {
    const Stub = createRoutesStub([
      {
        path: "/jobs/new",
        Component: () => (
          <JobPostingEditor
            initialPosting={MINIMAL}
            version={null}
            result={undefined}
            jobId={null}
            published={false}
            viewerPersonId="00000000-0000-4000-8000-000000000001"
            initialPeople={{
              owners: [
                { personId: "00000000-0000-0000-0000-0000000000aa", name: "Hajime Hoshino" },
              ],
              interviewers: [],
            }}
            tellFilled={0}
            organizationName="Harukawa"
            companyIntro={null}
            memberOptions={[]}
          />
        ),
      },
      { path: "/candidates/count", loader: () => ({ count: 0 }) },
    ]);
    const markup = renderToStaticMarkup(
      <I18nextProvider i18n={jaTestInstance()}>
        <Stub initialEntries={["/jobs/new"]} />
      </I18nextProvider>,
    );
    expect(markup).not.toContain("data-rewrite-field");
    expect(markup).not.toContain("posting-description-rewrite");
  });
});

describe("employment type defaults", () => {
  const employmentSelectOf = (markup: string): string => {
    const at = markup.indexOf('data-testid="posting-employment-type"');
    expect(at).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<select", at), markup.indexOf("</select>", at));
  };

  it("preselects FULL_TIME for new postings", () => {
    const select = employmentSelectOf(renderEditor(MINIMAL, false, null, { version: null }));
    expect(select).toMatch(/<option value="FULL_TIME"[^>]*selected/);
    expect(select).not.toMatch(/<option value=""[^>]*selected/);
  });

  it("preserves an unset employmentType on existing postings", () => {
    const select = employmentSelectOf(renderEditor(MINIMAL));
    expect(select).toMatch(/<option value=""[^>]*selected/);
    expect(select).not.toMatch(/<option value="FULL_TIME"[^>]*selected/);
  });

  it("preserves stored FULL_TIME on existing postings", () => {
    const select = employmentSelectOf(renderEditor(RICH));
    expect(select).toMatch(/<option value="FULL_TIME"[^>]*selected/);
  });
});

describe("marking required contract fields", () => {
  const labelOf = (markup: string, testId: string): string => {
    const at = markup.indexOf(`data-testid="${testId}"`);
    expect(at).toBeGreaterThan(-1);
    return markup.slice(markup.lastIndexOf("<label", at), markup.indexOf("</label>", at));
  };

  it("always marks only title and description as required without native submission blocking", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup.split(">必須</span>").length - 1).toBe(2);
    expect(labelOf(markup, "posting-title")).toContain(">必須</span>");
    // The badge is a separate word in the name (D-215), on a <label> that names the textarea.
    expect(markup).toMatch(/<label for="[^"]+"[^>]*>業務内容 <span[^>]*>必須<\/span><\/label>/);
    expect(labelOf(markup, "posting-employment-type")).not.toContain(">必須</span>");
    expect(markup).not.toMatch(/data-testid="posting-title"[^>]*\brequired\b/);
    expect(markup).not.toMatch(/data-testid="posting-save"[^>]*\bdisabled\b/);
  });

  it("marks start and end only when working hours are enabled and leaves optional fields unmarked", () => {
    const withHours = jobPostingSchema.parse({
      ...MINIMAL,
      laborConditions: {
        workingHours: { start: "09:00", end: "18:00", overtime: false },
      },
    });
    const markup = renderEditor(withHours);
    expect(markup.split(">必須</span>").length - 1).toBe(4);
    expect(labelOf(markup, "posting-work-start")).toContain(">必須</span>");
    expect(labelOf(markup, "posting-work-end")).toContain(">必須</span>");
    expect(labelOf(markup, "posting-break-minutes")).not.toContain(">必須</span>");
    expect(labelOf(markup, "posting-holidays")).not.toContain(">必須</span>");
  });
});

describe("publication checklist help links and closing note", () => {
  it("links employer_name to /company when the organization name is empty", () => {
    const markup = renderEditor(MINIMAL, false, null, { organizationName: "" });
    const at = markup.indexOf('data-testid="publish-item-employer_name"');
    expect(at).toBeGreaterThan(-1);
    const item = markup.slice(at, markup.indexOf("</li>", at));
    expect(item).toContain('data-testid="publish-item-employer-name-link"');
    expect(item).toContain('href="/company"');
    expect(item).toContain("会社の情報で書く");
  });

  it("omits the help link when employer_name is complete", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup).not.toContain('data-testid="publish-item-employer-name-link"');
  });

  it("notes the remaining count and publication requirements", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup).toMatch(/残り\d+項目。すべて✓になると公開できます。/);
  });
});

describe("showing all fields with only canonical requirements after removing form settings", () => {
  it("always renders formerly configurable widgets without props", () => {
    const markup = renderEditor(RICH);
    for (const testId of [
      "posting-occupations",
      "posting-employment-type",
      "posting-side-job-acceptance",
      "posting-office-frequency",
      "posting-applicant-location",
      "section-skills",
      "section-materials",
    ]) {
      expect(markup).toContain(`data-testid="${testId}"`);
    }
  });

  it("derives required markers exclusively from the canonical contract", () => {
    // Contract-required title/description, plus RICH's one uncategorized material
    // row whose detail is contract-required.
    expect(renderEditor(RICH).split(">必須</span>").length - 1).toBe(3);
  });

  it("limits the publication checklist to twelve statutory items", () => {
    const markup = renderEditor(RICH);
    const items = [
      ...markup.matchAll(/data-testid="publish-item-([a-z_]+)" data-met="(true|false)"/g),
    ];
    expect(items).toHaveLength(12);
  });
});

function expectSectionBetweenBasicsAndContact(markup: string) {
  const basicsAt = markup.indexOf('data-testid="section-basics"');
  const hiringAt = markup.indexOf('data-testid="section-hiring-organization"');
  const contactAt = markup.indexOf('data-testid="section-contact"');
  expect(hiringAt).toBeGreaterThan(basicsAt);
  expect(contactAt).toBeGreaterThan(hiringAt);
}

describe("employer address", () => {
  it("the editor draws the recruiting-entity section with the server-owned name and the address input, hinting while empty", () => {
    const markup = renderEditor(MINIMAL);
    expect(markup).toContain('data-testid="section-hiring-organization"');
    expect(markup).toContain('data-testid="posting-hiring-organization-name">Harukawa</p>');
    expect(markup).toContain('id="posting-hiring-organization-address"');
    expect(markup).toContain('placeholder="都道府県・市区町村・番地・建物名"');
    expect(markup).toContain("住所を入力すると、インターネットへの掲載を選べます。");
    expectSectionBetweenBasicsAndContact(markup);
  });

  it("a stored address opens into the field and the hint is gone; a no-edit save is a fixed point", () => {
    const withAddress = jobPostingSchema.parse({
      ...MINIMAL,
      hiringOrganization: { name: "Harukawa", address: "1-1-1 Marunouchi, Chiyoda, Tokyo" },
    });
    const markup = renderEditor(withAddress);
    expect(markup).toContain('value="1-1-1 Marunouchi, Chiyoda, Tokyo"');
    expect(markup).not.toContain("住所を入力すると、インターネットへの掲載を選べます。");
    expect(assemblePosting(withAddress, postingDraft(withAddress))).toEqual(withAddress);
  });

  it('the address assembles into hiringOrganization.address, trimmed; an emptied field prunes the key rather than storing ""', () => {
    const draft = postingDraft(MINIMAL);
    expect(
      assemblePosting(MINIMAL, {
        ...draft,
        hiringOrganizationAddress: "  1-1-1 Marunouchi, Chiyoda, Tokyo  ",
      }).hiringOrganization,
    ).toEqual({ name: "Harukawa", address: "1-1-1 Marunouchi, Chiyoda, Tokyo" });
    const withAddress = jobPostingSchema.parse({
      ...MINIMAL,
      hiringOrganization: { name: "Harukawa", address: "1-1-1 Marunouchi, Chiyoda, Tokyo" },
    });
    const cleared = assemblePosting(withAddress, {
      ...postingDraft(withAddress),
      hiringOrganizationAddress: "",
    });
    expect(cleared.hiringOrganization).toEqual({ name: "Harukawa" });
    expect(Object.hasOwn(cleared.hiringOrganization, "address")).toBe(false);
  });
});
