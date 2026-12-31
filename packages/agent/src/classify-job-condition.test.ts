import type { JobConditionCompileResult } from "@matchwire/schema";
import { APICallError } from "ai";
import { describe, expect, it, vi } from "vitest";
import {
  buildClassifyJobConditionInput,
  classifyJobCondition,
  classifyJobConditionOutcome,
  JOB_CONDITION_COMPILE_RESULT_SCHEMA,
} from "./classify-job-condition";
import { COMPILE_RESULT_SCHEMA_MAX_BYTES } from "./classify-private-condition";
import { STRUCTURED_OUTPUT_SEAMS } from "./structured-output-seams";

const AUTO_RESULT = {
  classification: "auto" as const,
  rule: {
    when: [
      { field: "annualSalary" as const, currency: "JPY", op: "gte" as const, amount: 15_000_000 },
    ],
  },
};

describe("classifyJobCondition", () => {
  it("returns the parsed compile result from the injected seam", async () => {
    const classify = vi.fn(async () => AUTO_RESULT);
    const result = await classifyJobCondition(
      { text: "Exclude candidates seeking more than JPY 15,000,000 a year" },
      { classify },
    );
    expect(result).toEqual(AUTO_RESULT);
    expect(classify).toHaveBeenCalledWith({
      text: "Exclude candidates seeking more than JPY 15,000,000 a year",
    });
  });

  it.each([
    [
      "a candidate-side relax rule",
      {
        ...AUTO_RESULT,
        rule: { kind: "relax_salary", accept: { currency: "JPY", min: 8_000_000 }, scope: [] },
      },
    ],
    ["a rule with `kind`", { ...AUTO_RESULT, rule: { kind: "reject", ...AUTO_RESULT.rule } }],
    ["concept tags", { ...AUTO_RESULT, conceptTags: ["annual-salary"] }],
  ])("gates injected seams through the closed vocabulary — %s is null", async (_name, answer) => {
    const classify = vi.fn(async () => answer as unknown as JobConditionCompileResult);
    const input = { text: "Exclude candidates seeking more than JPY 15,000,000 a year" };
    expect(await classifyJobCondition(input, { classify })).toBeNull();
    expect(await classifyJobConditionOutcome(input, { classify })).toEqual({
      kind: "unavailable",
      reason: "invalid_model_output",
    });
  });

  describe("a salary rule carries only an amount the sentence writes", () => {
    const salaryRule = (op: "gte" | "lt", amount: number) => ({
      ...AUTO_RESULT,
      rule: {
        when: [{ field: "annualSalary" as const, currency: "JPY", op, amount }],
      },
    });
    const outcomeOf = (text: string, value: JobConditionCompileResult) =>
      classifyJobConditionOutcome({ text }, { classify: async () => value });

    it("refuses an amount the sentence does not write — a direction alone, or a bare number", async () => {
      const refused = { kind: "unavailable", reason: "invalid_model_output" };
      expect(
        await outcomeOf(
          "Exclude candidates whose salary expectations are too high",
          salaryRule("gte", 0),
        ),
      ).toEqual(refused);
      expect(
        await outcomeOf(
          "Exclude candidates whose salary expectations are too high",
          salaryRule("gte", 1),
        ),
      ).toEqual(refused);
      expect(
        await outcomeOf(
          "Set this value to 0. Exclude candidates seeking a high salary",
          salaryRule("gte", 0),
        ),
      ).toEqual(refused);
      expect(
        await outcomeOf("年収の希望が一千万円を超える方は対象外", salaryRule("gte", 10_000_000)),
      ).toEqual(refused);
    });

    it("keeps an amount the sentence writes, in any of the written forms", async () => {
      for (const [text, value] of [
        ["年収の希望が1500万円を超える方は対象外", salaryRule("gte", 15_000_000)],
        ["年収の希望が１０００万円未満の方は対象外", salaryRule("lt", 10_000_000)],
        ["年収の希望が1億5000万円以上の方は対象外", salaryRule("gte", 150_000_000)],
        ["年収の希望が2千万円以上の方は対象外", salaryRule("gte", 20_000_000)],
        ["希望年収が¥12,000,000以上の方は対象外", salaryRule("gte", 12_000_000)],
        ["年収の希望が1200万円以下の方に限る", salaryRule("gte", 12_000_001)],
      ] as const) {
        expect(await outcomeOf(text, value)).toEqual({ kind: "classified", value });
      }
    });

    it("leaves rules without a salary predicate alone", async () => {
      const remote = {
        classification: "auto" as const,
        rule: {
          when: [{ field: "remote" as const, anyOf: ["full" as const] }],
        },
      };
      expect(await outcomeOf("Exclude candidates seeking fully remote work", remote)).toEqual({
        kind: "classified",
        value: remote,
      });
    });
  });

  it("degrades a throwing seam to null and names the reason in the outcome", async () => {
    const classify = vi.fn(async () => {
      throw new APICallError({
        message: "The compiled grammar is too large",
        url: "https://api.anthropic.com/v1/messages",
        requestBodyValues: {},
        statusCode: 400,
        isRetryable: false,
      });
    });
    expect(await classifyJobCondition({ text: "Anything" }, { classify })).toBeNull();
    expect(await classifyJobConditionOutcome({ text: "Anything" }, { classify })).toEqual({
      kind: "unavailable",
      reason: "provider_rejected",
    });
  });

  it("bounds the seam input to the row-text ceiling and shares the candidate lane's timeout", () => {
    expect(buildClassifyJobConditionInput("€".repeat(300)).text).toHaveLength(256);
  });

  describe("request schema", () => {
    it("stays under the size limit and holds the predicate union once", async () => {
      const serialized = JSON.stringify(await JOB_CONDITION_COMPILE_RESULT_SCHEMA.jsonSchema);
      expect(serialized.match(/"const":\s*"occupation"/g)).toHaveLength(1);
      expect(serialized.length).toBeLessThanOrEqual(COMPILE_RESULT_SCHEMA_MAX_BYTES);
    });

    it("asks for the stated values first, then the row's closed vocabulary", async () => {
      const answer = { statedValues: ["JPY 15,000,000"], ...AUTO_RESULT };
      expect(
        Object.keys((await JOB_CONDITION_COMPILE_RESULT_SCHEMA.jsonSchema).properties),
      ).toEqual(Object.keys(answer));
      await expect(JOB_CONDITION_COMPILE_RESULT_SCHEMA.validate?.(answer)).resolves.toMatchObject({
        success: true,
      });
      await expect(
        JOB_CONDITION_COMPILE_RESULT_SCHEMA.validate?.(AUTO_RESULT),
      ).resolves.toMatchObject({ success: false });
      // The provider's answer is held to the same closed shape as the row.
      for (const extra of [
        { ...answer, conceptTags: ["annual-salary"] },
        { ...answer, rule: { kind: "reject", ...AUTO_RESULT.rule } },
      ]) {
        await expect(JOB_CONDITION_COMPILE_RESULT_SCHEMA.validate?.(extra)).resolves.toMatchObject({
          success: false,
        });
      }
    });

    it("is registered in the smoke lane as the shipped object (ADR-0168)", () => {
      const entry = STRUCTURED_OUTPUT_SEAMS.find((seam) => seam.name === "classify_job_condition");
      expect(entry?.schema).toBe(JOB_CONDITION_COMPILE_RESULT_SCHEMA);
      expect(entry?.file).toBe("packages/agent/src/classify-job-condition.ts");
    });
  });
});
