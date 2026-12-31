import { describe, expect, it } from "vitest";
import { localeTestInstance } from "../i18n/test-instance";
import {
  JOB_POSTING_TARGET_SEATS,
  jobPostingErrorSummaryItems,
  jobPostingErrorTarget,
  splitJobPostingFieldErrors,
  type JobPostingErrorTarget,
} from "./job-posting-field-errors";

describe("jobPostingErrorTarget", () => {
  it.each([
    ["occupations.0.uri", "occupations"],
    ["applicantLocation.countries.0", "applicantLocation"],
    ["skillRequirements.1.name", "skills"],
    ["languageRequirements", "languageRequirements"],
    ["languageRequirements.0.language", "languageRequirements"],
    ["languageRequirements.1.level", "languageRequirements"],
    ["educationRequirement", "educationRequirement"],
    ["educationRequirement.minLevel", "educationRequirement"],
    ["educationRequirement.detail", "educationRequirement"],
    ["certificationRequirements", "certificationRequirements"],
    ["certificationRequirements.0.name", "certificationRequirements"],
    // The contact section claims its three fields; the bare object path
    // (the missing-channel refinement) lands on the phone field.
    ["contact", "contactPhone"],
    ["contact.phone", "contactPhone"],
    ["contact.email", "contactEmail"],
    ["contact.note", "contactNote"],
    ["laborConditions.socialInsurance.0", "socialInsurance"],
    ["laborConditions.probation.exists", "probation"],
    ["laborConditions.workingHours.start", "workStart"],
    ["laborConditions.smokingPolicy.note", "smokingNote"],
  ] as const)("maps %s to %s", (path, target) => {
    expect(jobPostingErrorTarget(path)).toBe(target);
  });

  it.each([
    "",
    "schemaVersion",
    "hiringOrganization.name",
    "remote",
    "experienceRequirement.minYears",
    "laborConditions.unknownCondition",
    "laborConditions.workingHours.unknownKey",
  ])("retains %s as an unassigned error without a widget", (path) => {
    expect(jobPostingErrorTarget(path)).toBeNull();
  });
});

describe("splitJobPostingFieldErrors", () => {
  it("takes the first error per destination and keeps distinct hidden or unknown messages", () => {
    const drawn = new Set<JobPostingErrorTarget>(["title", "workStart"]);
    const split = splitJobPostingFieldErrors(
      [
        { path: "title", message: "required" },
        { path: "title", message: "later" },
        { path: "laborConditions.workingHours.start", message: "invalid" },
        { path: "occupations.0.uri", message: "residual" },
        { path: "unknown", message: "residual" },
      ],
      drawn,
    );

    expect(split.fieldErrorOf("title")).toBe("required");
    expect(split.fieldErrorOf("workStart")).toBe("invalid");
    expect(split.residual).toEqual([{ path: "occupations.0.uri", message: "residual" }]);
  });
});

describe("JOB_POSTING_TARGET_SEATS", () => {
  // The Record type already forces every target at compile time; this pins
  // that each seat's label is a real jobs catalog key in all four locales.
  it.each(["ja", "en", "zh-Hans", "zh-Hant"] as const)(
    "AC13: every seat's label exists in the %s jobs catalog",
    (locale) => {
      const i18n = localeTestInstance(locale);
      for (const [target, seat] of Object.entries(JOB_POSTING_TARGET_SEATS)) {
        const value = i18n.getResource(locale, "jobs", seat.label);
        expect(typeof value, `${target} → ${seat.label}`).toBe("string");
        expect(value, `${target} → ${seat.label}`).not.toBe("");
        expect(seat.testId).toMatch(/^(posting-|md-editor-)/);
      }
    },
  );
});

describe("jobPostingErrorSummaryItems", () => {
  const ja = localeTestInstance("ja");
  const labelOf = (key: string): string => ja.t(`jobs:${key}`);

  it("names every refusal with its field, keeps an unknown path nameless, and collapses an exact repeat", () => {
    const items = jobPostingErrorSummaryItems(
      [
        { path: "title", message: "Please fill in this field." },
        { path: "laborConditions.workingHours.start", message: "Invalid value." },
        { path: "contact.phone", message: "Please fill in this field." },
        { path: "schemaVersion", message: "Invalid value." },
        { path: "remote", message: "Invalid value." },
        { path: "title", message: "Please fill in this field." },
      ],
      labelOf,
    );
    expect(items).toEqual([
      {
        label: "求人タイトル",
        message: "Please fill in this field.",
        targetTestId: "posting-title",
      },
      {
        label: "始業 (HH:MM)",
        message: "Invalid value.",
        targetTestId: "posting-work-start",
      },
      {
        label: "電話番号",
        message: "Please fill in this field.",
        targetTestId: "posting-contact-phone",
      },
      { message: "Invalid value." },
    ]);
  });

  it("keeps two targets that share a seat as two lines when their names differ", () => {
    const items = jobPostingErrorSummaryItems(
      [
        { path: "baseSalary", message: "Please fill in this field." },
        { path: "baseSalary.currency", message: "Please fill in this field." },
      ],
      labelOf,
    );
    expect(items.map((item) => item.label)).toEqual(["給与", "通貨"]);
    expect(items.map((item) => item.targetTestId)).toEqual([
      "posting-salary-currency",
      "posting-salary-currency",
    ]);
  });

  it("keeps two different messages on one field as two lines", () => {
    const items = jobPostingErrorSummaryItems(
      [
        { path: "title", message: "Please fill in this field." },
        { path: "title", message: "Too long." },
      ],
      labelOf,
    );
    expect(items.map((item) => item.message)).toEqual(["Please fill in this field.", "Too long."]);
  });
});
