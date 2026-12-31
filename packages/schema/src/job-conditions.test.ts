import { describe, expect, it } from "vitest";
import { conditionRulePredicateSchema } from "./private-condition-rules";
import {
  PRIVATE_CONDITION_ROWS_MAX,
  privateConditionClassificationSchema,
} from "./private-conditions";
import { jobConditionCompileResultSchema, jobConditionRuleSchema } from "./job-condition-rules";
import {
  JOB_CONDITION_ROWS_MAX,
  jobConditionClassificationSchema,
  jobConditionTextSchema,
} from "./job-conditions";

// Check identity because copies of the same enum can diverge.

const RULE = {
  when: [{ field: "remote" as const, anyOf: ["full" as const] }],
};

describe("job-condition vocabulary shares the candidate side's by identity", () => {
  it("classification schema and row ceiling are the same objects/values", () => {
    expect(jobConditionClassificationSchema).toBe(privateConditionClassificationSchema);
    expect(JOB_CONDITION_ROWS_MAX).toBe(PRIVATE_CONDITION_ROWS_MAX);
    expect(JOB_CONDITION_ROWS_MAX).toBe(20);
  });

  it("the rule's predicate element IS conditionRulePredicateSchema (imported, not copied)", () => {
    expect(jobConditionRuleSchema.shape.when.element).toBe(conditionRulePredicateSchema);
  });

  it("condition text is trimmed, non-empty, and short-string bounded", () => {
    expect(jobConditionTextSchema.parse("  Exclude fully remote applicants  ")).toBe(
      "Exclude fully remote applicants",
    );
    expect(jobConditionTextSchema.safeParse("").success).toBe(false);
    expect(jobConditionTextSchema.safeParse("a".repeat(257)).success).toBe(false);
    expect(jobConditionTextSchema.safeParse("€".repeat(256)).success).toBe(true);
  });
});

describe("compile-result contract — auto ⇔ rule", () => {
  it("auto carries exactly one rule; every other classification carries none", () => {
    expect(
      jobConditionCompileResultSchema.safeParse({
        classification: "auto",
        rule: RULE,
      }).success,
    ).toBe(true);
    expect(
      jobConditionCompileResultSchema.safeParse({
        classification: "auto",
        rule: null,
      }).success,
    ).toBe(false);
    for (const classification of ["protected", "unsupported", "subjective", "ambiguous"]) {
      expect(
        jobConditionCompileResultSchema.safeParse({ classification, rule: null }).success,
      ).toBe(true);
      expect(
        jobConditionCompileResultSchema.safeParse({
          classification,
          rule: RULE,
        }).success,
      ).toBe(false);
    }
  });

  it("an answer that carries concept tags is refused, with a rule and without one", () => {
    for (const answer of [
      { classification: "auto", rule: RULE },
      { classification: "subjective", rule: null },
    ]) {
      expect(jobConditionCompileResultSchema.safeParse(answer).success).toBe(true);
      expect(
        jobConditionCompileResultSchema.safeParse({ ...answer, conceptTags: [] }).success,
      ).toBe(false);
    }
  });

  it("a rule has one effect and names none — `reject` and a relax kind are both refused", () => {
    expect(jobConditionRuleSchema.safeParse({ kind: "reject", ...RULE }).success).toBe(false);
    expect(
      jobConditionRuleSchema.safeParse({
        kind: "relax_salary",
        accept: { currency: "JPY", min: 8_000_000 },
        scope: [],
      }).success,
    ).toBe(false);
    expect(jobConditionRuleSchema.safeParse({ when: [] }).success).toBe(false);
    expect(
      jobConditionRuleSchema.safeParse({
        when: [{ field: "fit", verdict: "weak" }],
      }).success,
    ).toBe(false);
    expect(jobConditionRuleSchema.safeParse(RULE).success).toBe(true);
  });
});
