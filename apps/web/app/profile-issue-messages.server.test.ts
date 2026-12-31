import {
  BASICS_NAME_REQUIRED_MESSAGE,
  BASICS_SUMMARY_MAX_LENGTH,
  CERTIFICATE_FOLD_DUPLICATE_MESSAGE,
  PERIOD_COMPLETION_MESSAGE,
  RESUME_ENTRY_TEXT_MAX_LENGTH,
  SKILL_FOLD_DUPLICATE_MESSAGE,
  STRING_SHORT_MAX_LENGTH,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "./i18n/test-instance";
import { translateProfileIssues } from "./profile-issue-messages.server";
import { isRequiredProfileField } from "./profile-required-fields";

/**
 * Path-driven issue translation: no raw Zod English reaches the UI, and the
 * write boundary's basics.summary length issue gets its dedicated copy.
 */

const t = jaTestInstance().t;

describe("translateProfileIssues", () => {
  it("maps basics.summary to a length message with the numeric limit", () => {
    const [issue] = translateProfileIssues(t, [
      { path: "basics.summary", message: "summary must be at most 2000 characters" },
    ]);
    expect(issue?.path).toBe("basics.summary");
    expect(issue?.message).toBe(
      `自己紹介は${BASICS_SUMMARY_MAX_LENGTH}文字以内で入力してください。`,
    );
  });

  it("uses generic wording for other summary paths without code information", () => {
    const [issue] = translateProfileIssues(t, [{ path: "work.0.summary", message: "whatever" }]);
    expect(issue?.message).toBe("この内容では保存できません。入力を確かめてください。");
  });

  it("explains the required URL format for link fields", () => {
    const [issue] = translateProfileIssues(t, [
      { path: "publications.0.url", message: "Invalid URL", code: "invalid_format" },
    ]);
    expect(issue?.message).toBe("URLはhttps:// … の形で入れてください。");
  });

  it("maps custom codes on listed paths to numeric length limits (ADR-0153)", () => {
    const issues = translateProfileIssues(t, [
      { path: "work.0.summary", message: "raw", code: "custom" },
      { path: "skills.2.name", message: "raw", code: "custom" },
    ]);
    expect(issues[0]?.message).toBe(
      `この項目は${RESUME_ENTRY_TEXT_MAX_LENGTH}文字以内で入力してください。`,
    );
    expect(issues[1]?.message).toBe(
      `この項目は${STRING_SHORT_MAX_LENGTH}文字以内で入力してください。`,
    );
  });

  it("maps duplicate normalized skills to duplicateSkill instead of length", () => {
    const [issue] = translateProfileIssues(t, [
      { path: "skills.1.name", message: SKILL_FOLD_DUPLICATE_MESSAGE, code: "custom" },
    ]);
    expect(issue?.message).toBe("同じスキルが既にあります。");
  });

  it("maps duplicate normalized certificates to duplicateCertificate instead of length or skill errors", () => {
    const [issue] = translateProfileIssues(t, [
      { path: "certificates.1.name", message: CERTIFICATE_FOLD_DUPLICATE_MESSAGE, code: "custom" },
    ]);
    expect(issue?.message).toBe("同じ資格が既にあります。");
  });

  it("keeps the entry path for incomplete period messages", () => {
    const issues = translateProfileIssues(t, [
      { path: "work.0", message: PERIOD_COMPLETION_MESSAGE, code: "custom" },
      { path: "education.1", message: PERIOD_COMPLETION_MESSAGE, code: "custom" },
    ]);
    for (const issue of issues) {
      expect(issue.message).toBe("終了年月を入れるか、在籍中・在学中のチェックを付けてください。");
    }
  });

  it("uses name-specific wording instead of length when rejecting removal of a saved name", () => {
    // Field-naming copy: the /profile editor clearing a saved name is the one
    // flow that reaches it, and the copy points at the name input there.
    const [issue] = translateProfileIssues(t, [
      { path: "basics.name", message: BASICS_NAME_REQUIRED_MESSAGE, code: "custom" },
    ]);
    expect(issue?.message).toBe("氏名を入力してください。");
  });

  it("prioritizes length over required for oversized mandatory fields", () => {
    const [issue] = translateProfileIssues(t, [
      { path: "work.0.name", message: "raw", code: "custom" },
    ]);
    expect(issue?.message).toBe(`この項目は${STRING_SHORT_MAX_LENGTH}文字以内で入力してください。`);
  });

  it("falls back to generic text for custom codes on unknown paths", () => {
    const [issue] = translateProfileIssues(t, [
      { path: "basics.location", message: "raw", code: "custom" },
    ]);
    expect(issue?.message).toBe("この内容では保存できません。入力を確かめてください。");
  });

  it("distinguishes required fields from unknown paths including retired email", () => {
    // work.0.name (employer) is contract-required, so it pins the required
    // mapping itself rather than a field that may later turn optional.
    expect(isRequiredProfileField("work", "name")).toBe(true);
    const issues = translateProfileIssues(t, [
      { path: "work.0.name", message: "raw" },
      { path: "basics.email", message: "raw" },
    ]);
    expect(issues[0]?.message).toBe("入力してください。");
    expect(issues[1]?.message).toBe("この内容では保存できません。入力を確かめてください。");
  });

  it("maps a path-only basics.name issue to blank input wording without requiring a name", () => {
    expect(isRequiredProfileField("basics", "name")).toBe(false);
    const [issue] = translateProfileIssues(t, [{ path: "basics.name", message: "raw" }]);
    expect(issue?.message).toBe("入力してください。");
  });

  it("keeps generic wording for structured fields instead of blank input wording", () => {
    const [issue] = translateProfileIssues(t, [{ path: "basics.location", message: "raw" }]);
    expect(issue?.message).toBe("この内容では保存できません。入力を確かめてください。");
  });
});
