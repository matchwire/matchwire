import {
  JOB_DESCRIPTION_MAX_LENGTH,
  JOB_POSTING_VERSION,
  jobPostingSchema,
  jobPostingWriteSchema,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { localeTestInstance } from "./i18n/test-instance";
import { translateJobPostingIssues } from "./job-posting-issue-messages.server";

const BASE = {
  schemaVersion: JOB_POSTING_VERSION,
  title: "SRE",
  description: "Keep the service reliable",
  hiringOrganization: { name: "Harukawa" },
};

function issuesOf(candidate: unknown) {
  const parsed = jobPostingSchema.safeParse(candidate);
  if (parsed.success) throw new Error("test candidate unexpectedly parsed");
  return parsed.error.issues.map((issue) => ({ ...issue, message: "RAW_ZOD_SENTINEL" }));
}

describe("translateJobPostingIssues", () => {
  it("maps a missing required path to required and discards the raw message", () => {
    const issues = issuesOf({
      schemaVersion: JOB_POSTING_VERSION,
      hiringOrganization: { name: "Harukawa" },
      laborConditions: { workingHours: { overtime: false } },
    });
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);

    expect(translated).toEqual([
      { path: "title", message: "入力してください。" },
      { path: "description", message: "入力してください。" },
      { path: "laborConditions.workingHours.start", message: "入力してください。" },
      { path: "laborConditions.workingHours.end", message: "入力してください。" },
    ]);
    expect(JSON.stringify(translated)).not.toContain("RAW_ZOD_SENTINEL");
  });

  it("maps HH:MM format, range, enum, strict and refine violations to invalid", () => {
    const issues = issuesOf({
      ...BASE,
      employmentType: "GIG",
      baseSalary: { min: 200, max: 100 },
      laborConditions: {
        workingHours: { start: "25:00", end: "18:00", overtime: false },
        unknownCondition: true,
      },
      unknownRoot: true,
    });
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);

    expect(translated).toContainEqual({
      path: "laborConditions.workingHours.start",
      message: "この内容では保存できません。入力を確かめてください。",
    });
    expect(translated).toContainEqual({
      path: "baseSalary.min",
      message: "この内容では保存できません。入力を確かめてください。",
    });
    expect(translated).toContainEqual({
      path: "employmentType",
      message: "この内容では保存できません。入力を確かめてください。",
    });
    expect(translated.every(({ message }) => message !== "RAW_ZOD_SENTINEL")).toBe(true);
    expect(translated.every(({ message }) => message.includes("保存できません"))).toBe(true);
  });

  it.each([
    ["en", "Please fill in this field.", "This value can't be saved. Check the input."],
    ["ja", "入力してください。", "この内容では保存できません。入力を確かめてください。"],
    ["zh-Hans", "请填写此项。", "无法保存此内容，请检查输入。"],
    ["zh-Hant", "請填寫此項。", "無法儲存此內容，請檢查輸入。"],
  ] as const)("returns required and invalid messages for %s", (locale, required, invalid) => {
    const t = localeTestInstance(locale).t;
    expect(translateJobPostingIssues(t, issuesOf({ ...BASE, title: "" }))).toContainEqual({
      path: "title",
      message: required,
    });
    expect(
      translateJobPostingIssues(
        t,
        issuesOf({
          ...BASE,
          laborConditions: {
            workingHours: { start: "25:00", end: "18:00", overtime: false },
          },
        }),
      ),
    ).toContainEqual({ path: "laborConditions.workingHours.start", message: invalid });
  });

  it("maps missing detail for the other category to required without triggering the length rule", () => {
    const issues = issuesOf({
      ...BASE,
      materialRequirements: [{ kind: "other", stage: "match", necessity: "required" }],
    });
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);
    expect(translated).toEqual([
      { path: "materialRequirements.0.detail", message: "入力してください。" },
    ]);
  });

  it("maps a note without contact methods to contact.phone required instead of length", () => {
    const issues = issuesOf({ ...BASE, contact: { note: "Recruiter" } });
    expect(issues).toHaveLength(1);
    expect((issues[0] as { params?: unknown }).params).toEqual({ requiredChannel: true });
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);
    expect(translated).toEqual([{ path: "contact.phone", message: "入力してください。" }]);
  });

  it("reports length for oversized hiringOrganization.address and invalid for type errors", () => {
    const over = jobPostingWriteSchema.safeParse({
      ...BASE,
      hiringOrganization: {
        ...BASE.hiringOrganization,
        address: "a".repeat(STRING_SHORT_MAX_LENGTH + 1),
      },
    });
    if (over.success) throw new Error("over-ceiling address unexpectedly parsed");
    const overIssues = over.error.issues.map((issue) => ({
      ...issue,
      message: "RAW_ZOD_SENTINEL",
    }));
    expect(translateJobPostingIssues(localeTestInstance("ja").t, overIssues)).toEqual([
      {
        path: "hiringOrganization.address",
        message: `この項目は${STRING_SHORT_MAX_LENGTH}文字以内で入力してください。`,
      },
    ]);

    const invalid = issuesOf({
      ...BASE,
      hiringOrganization: { ...BASE.hiringOrganization, address: 42 },
    });
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.code).toBe("invalid_type");
    expect(translateJobPostingIssues(localeTestInstance("ja").t, invalid)).toEqual([
      {
        path: "hiringOrganization.address",
        message: "この内容では保存できません。入力を確かめてください。",
      },
    ]);
  });

  it("distinguishes oversized materialRequirements detail from the other custom rule at the same path", () => {
    const parsed = jobPostingWriteSchema.safeParse({
      ...BASE,
      materialRequirements: [
        { kind: "other", detail: "a".repeat(1_001), stage: "match", necessity: "required" },
      ],
    });
    if (parsed.success) throw new Error("over-ceiling material detail unexpectedly parsed");
    const issues = parsed.error.issues.map((issue) => ({ ...issue, message: "RAW_ZOD_SENTINEL" }));
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);
    expect(translated).toEqual([
      {
        path: "materialRequirements.0.detail",
        message: "この項目は1000文字以内で入力してください。",
      },
    ]);
  });

  it("reports invalid instead of length for duplicate folded certificationRequirements names", () => {
    const parsed = jobPostingWriteSchema.safeParse({
      ...BASE,
      certificationRequirements: [{ name: "AWS SAA" }, { name: "aws saa" }],
    });
    if (parsed.success) throw new Error("fold-duplicate certifications unexpectedly parsed");
    const issues = parsed.error.issues.map((issue) => ({ ...issue, message: "RAW_ZOD_SENTINEL" }));
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);
    expect(translated).toEqual([
      {
        path: "certificationRequirements.1.name",
        message: "この内容では保存できません。入力を確かめてください。",
      },
    ]);
  });

  it("reports invalid instead of length for duplicate folded skillRequirements names", () => {
    const parsed = jobPostingWriteSchema.safeParse({
      ...BASE,
      skillRequirements: [
        { name: "TypeScript", necessity: "required" },
        { name: "typescript", necessity: "preferred" },
      ],
    });
    if (parsed.success) throw new Error("fold-duplicate requirements unexpectedly parsed");
    const issues = parsed.error.issues.map((issue) => ({ ...issue, message: "RAW_ZOD_SENTINEL" }));
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);
    expect(translated).toEqual([
      {
        path: "skillRequirements.1.name",
        message: "この内容では保存できません。入力を確かめてください。",
      },
    ]);
  });

  it("reports the numeric write limit instead of required for excess length (ADR-0153)", () => {
    const parsed = jobPostingWriteSchema.safeParse({
      ...BASE,
      title: "a".repeat(STRING_SHORT_MAX_LENGTH + 1),
      description: "a".repeat(JOB_DESCRIPTION_MAX_LENGTH + 1),
    });
    if (parsed.success) throw new Error("over-ceiling posting unexpectedly parsed");
    const issues = parsed.error.issues.map((issue) => ({ ...issue, message: "RAW_ZOD_SENTINEL" }));
    const translated = translateJobPostingIssues(localeTestInstance("ja").t, issues);

    expect(translated).toContainEqual({
      path: "title",
      message: `この項目は${STRING_SHORT_MAX_LENGTH}文字以内で入力してください。`,
    });
    expect(translated).toContainEqual({
      path: "description",
      message: `この項目は${JOB_DESCRIPTION_MAX_LENGTH}文字以内で入力してください。`,
    });
    expect(translated.every(({ message }) => message !== "入力してください。")).toBe(true);
  });
});
