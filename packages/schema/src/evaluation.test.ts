import { describe, expect, it } from "vitest";
import {
  candidateEvaluationSchema,
  EVALUATION_COMMENT_MAX_LENGTH,
  EVALUATION_GRADES,
  evaluationGradeSchema,
} from "./evaluation";

/**
 * The single grade axis is exactly S/A/B (no C/decline), and the working-state contract narrows to
 * {grade, note, updatedAt} — strict, with the read note ceiling staying 2000 while the write limit constant is
 * 300.
 */

const base = {
  grade: "A",
  note: "Schedule an early first interview",
  updatedAt: "2026-07-05T00:00:00.000Z",
};

describe("evaluation vocabularies", () => {
  it("limits EVALUATION_GRADES to S, A and B without C or decline", () => {
    expect(EVALUATION_GRADES).toEqual(["S", "A", "B"]);
  });

  it("refuses unknown grades", () => {
    expect(evaluationGradeSchema.safeParse("C").success).toBe(false);
    expect(evaluationGradeSchema.safeParse("s").success).toBe(false);
    expect(evaluationGradeSchema.safeParse("").success).toBe(false);
  });

  it("the write limit for a CHANGED comment is 300 (read ceiling stays 2000)", () => {
    expect(EVALUATION_COMMENT_MAX_LENGTH).toBe(300);
  });
});

describe("candidateEvaluationSchema", () => {
  it("accepts each documented field, including grade S", () => {
    expect(candidateEvaluationSchema.parse(base)).toEqual(base);
    const s = { ...base, grade: "S" };
    expect(candidateEvaluationSchema.parse(s)).toEqual(s);
  });

  it("accepts a nullable grade and the empty comment", () => {
    const cleared = { ...base, grade: null, note: "" };
    expect(candidateEvaluationSchema.parse(cleared)).toEqual(cleared);
  });

  it("refuses unknown keys (strict) — the retired fields no longer parse", () => {
    expect(candidateEvaluationSchema.safeParse({ ...base, rank: 1 }).success).toBe(false);
    expect(candidateEvaluationSchema.safeParse({ ...base, personId: "x" }).success).toBe(false);
    expect(candidateEvaluationSchema.safeParse({ ...base, shortlisted: true }).success).toBe(false);
    expect(candidateEvaluationSchema.safeParse({ ...base, labels: ["Urgent"] }).success).toBe(
      false,
    );
  });

  it("refuses an unknown grade", () => {
    expect(candidateEvaluationSchema.safeParse({ ...base, grade: "C" }).success).toBe(false);
  });

  it("keeps the READ ceiling at 2000 — legacy memos and label folds parse", () => {
    expect(candidateEvaluationSchema.safeParse({ ...base, note: "a".repeat(2001) }).success).toBe(
      false,
    );
    expect(candidateEvaluationSchema.safeParse({ ...base, note: "€".repeat(2000) }).success).toBe(
      true,
    );
    // A comment longer than the 300-char WRITE limit still reads fine.
    expect(candidateEvaluationSchema.safeParse({ ...base, note: "a".repeat(301) }).success).toBe(
      true,
    );
  });

  it("requires every field (the seam always returns the whole shape)", () => {
    const { updatedAt: _updatedAt, ...missing } = base;
    expect(candidateEvaluationSchema.safeParse(missing).success).toBe(false);
  });
});
