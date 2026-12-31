import { describe, expect, it } from "vitest";
import {
  addStringLimitIssues,
  EMAIL_MAX_LENGTH,
  MESSAGE_BODY_MAX_LENGTH,
  STRING_LONG_MAX_LENGTH,
  STRING_MEDIUM_MAX_LENGTH,
  STRING_SHORT_MAX_LENGTH,
  type StringLimitRule,
  stringLimitForPath,
  stringLimitViolations,
  URL_MAX_LENGTH,
} from "./string-limits";

const rules: ReadonlyArray<StringLimitRule> = [
  { path: ["basics", "summary"], max: 5 },
  { path: ["work", "*", "highlights", "*"], max: 3 },
];

describe("string-limit tiers", () => {
  it("orders the tiers and pins the aliases (R2)", () => {
    expect(STRING_SHORT_MAX_LENGTH).toBe(256);
    expect(STRING_MEDIUM_MAX_LENGTH).toBe(1_000);
    expect(STRING_LONG_MAX_LENGTH).toBe(10_000);
    expect(EMAIL_MAX_LENGTH).toBe(254);
    expect(URL_MAX_LENGTH).toBe(2_048);
    expect(MESSAGE_BODY_MAX_LENGTH).toBe(STRING_LONG_MAX_LENGTH);
  });
});

describe("stringLimitViolations", () => {
  it("reports each over-ceiling string with its concrete path", () => {
    const violations = stringLimitViolations(
      {
        basics: { summary: "123456" },
        work: [{ highlights: ["okay", "ok"] }, { highlights: ["fine"] }],
      },
      rules,
    );
    expect(violations).toEqual([
      { path: ["basics", "summary"], max: 5 },
      { path: ["work", 0, "highlights", 0], max: 3 },
      { path: ["work", 1, "highlights", 0], max: 3 },
    ]);
  });

  it("skips absent fields, non-arrays, and exactly-at-ceiling strings", () => {
    expect(stringLimitViolations({ basics: { summary: "12345" } }, rules)).toEqual([]);
    expect(stringLimitViolations({ basics: {}, work: "not-an-array" }, rules)).toEqual([]);
    expect(stringLimitViolations(undefined, rules)).toEqual([]);
  });
});

describe("addStringLimitIssues", () => {
  it("emits one custom issue per violation, named after the field", () => {
    const issues: Array<{ code: string; path: Array<string | number>; message: string }> = [];
    addStringLimitIssues(
      { addIssue: (issue) => issues.push(issue) },
      { basics: { summary: "123456" }, work: [{ highlights: ["long"] }] },
      rules,
    );
    expect(issues).toEqual([
      {
        code: "custom",
        path: ["basics", "summary"],
        message: "summary must be at most 5 characters",
      },
      {
        code: "custom",
        path: ["work", 0, "highlights", 0],
        message: "highlights must be at most 3 characters",
      },
    ]);
  });
});

describe("stringLimitForPath", () => {
  it("resolves a concrete dotted path through * segments", () => {
    expect(stringLimitForPath(rules, "basics.summary")).toBe(5);
    expect(stringLimitForPath(rules, "work.12.highlights.0")).toBe(3);
  });

  it("returns undefined for uncovered or shape-mismatched paths", () => {
    expect(stringLimitForPath(rules, "basics.name")).toBeUndefined();
    expect(stringLimitForPath(rules, "work.notanindex.highlights.0")).toBeUndefined();
    expect(stringLimitForPath(rules, "basics.summary.extra")).toBeUndefined();
  });
});
