import { APICallError } from "ai";
import { describe, expect, it, vi } from "vitest";
import {
  buildClassifyPrivateConditionInput,
  classifyPrivateCondition,
  classifyPrivateConditionOutcome,
  COMPILE_RESULT_SCHEMA,
  COMPILE_RESULT_SCHEMA_MAX_BYTES,
  PROTECTED_CATEGORIES_SENTENCE,
} from "./classify-private-condition";

const AUTO_RESULT = {
  classification: "auto" as const,
  conceptTags: ["annual-salary"],
  rule: {
    kind: "relax_salary" as const,
    accept: { currency: "JPY", min: 8_000_000 },
    scope: [],
  },
};

describe("classifyPrivateCondition", () => {
  it("returns the parsed compile result from the injected seam", async () => {
    const classify = vi.fn(async () => AUTO_RESULT);
    const result = await classifyPrivateCondition(
      { text: "I would accept JPY 8 million per year" },
      { classify },
    );
    expect(result).toEqual(AUTO_RESULT);
    expect(classify).toHaveBeenCalledWith({ text: "I would accept JPY 8 million per year" });
  });

  it("gates injected seams through the closed vocabulary — a rule outside auto is null", async () => {
    const classify = vi.fn(async () => ({
      ...AUTO_RESULT,
      classification: "subjective" as const,
    }));
    expect(
      await classifyPrivateCondition({ text: "A great company culture" }, { classify }),
    ).toBeNull();
  });

  it("degrades a throwing seam to null — the caller refuses the save", async () => {
    const classify = vi.fn(async () => {
      throw new Error("LLM unavailable");
    });
    expect(await classifyPrivateCondition({ text: "Anything" }, { classify })).toBeNull();
  });

  it("bounds the seam input to the row-text ceiling", () => {
    expect(buildClassifyPrivateConditionInput(`${"€".repeat(300)}`).text).toHaveLength(256);
    expect(buildClassifyPrivateConditionInput("Short").text).toBe("Short");
  });

  /**
   * The request schema is the one part of this seam no injected-seam test exercises: an oversized one is
   * rejected by the provider (400) on EVERY call, so the whole lane refuses every save while the suite
   * stays green. These pin the two properties that kept it under Anthropic's grammar budget.
   */
  describe("request schema", () => {
    it("emits each reused subschema once instead of inlining every copy", async () => {
      const serialized = JSON.stringify(await COMPILE_RESULT_SCHEMA.jsonSchema);
      // The predicate union is reused by all four rule kinds (three `scope`s + `when`); inlining all four
      // copies is what blew the grammar budget, so one arm of it must appear exactly once.
      expect(serialized.match(/"const":\s*"occupation"/g)).toHaveLength(1);
      expect(serialized).toContain('"$ref"');
      expect(serialized.length).toBeLessThanOrEqual(COMPILE_RESULT_SCHEMA_MAX_BYTES);
    });

    it("still accepts exactly the closed vocabulary — references narrow nothing", async () => {
      await expect(COMPILE_RESULT_SCHEMA.validate?.(AUTO_RESULT)).resolves.toMatchObject({
        success: true,
      });
      await expect(
        COMPILE_RESULT_SCHEMA.validate?.({ ...AUTO_RESULT, classification: "subjective" }),
      ).resolves.toMatchObject({ success: false });
    });
  });

  it("renders every ADR-0146 category into the prompt canon", () => {
    expect(PROTECTED_CATEGORIES_SENTENCE).toContain("age");
    expect(PROTECTED_CATEGORIES_SENTENCE).toContain("union membership");
  });
});

describe("classifyPrivateConditionOutcome", () => {
  const failing = (error: unknown) =>
    vi.fn(async () => {
      throw error;
    });

  it("names a permanent provider refusal instead of hiding it behind a null", async () => {
    // The save path refuses identically for weather and for a shipped defect; only the reason tells the
    // reporting tier which of the two is happening. An oversized request schema is the second kind.
    const outcome = await classifyPrivateConditionOutcome(
      { text: "I would accept JPY 8 million per year" },
      {
        classify: failing(
          new APICallError({
            message: "The compiled grammar is too large",
            url: "https://api.anthropic.com/v1/messages",
            requestBodyValues: {},
            statusCode: 400,
            isRetryable: false,
          }),
        ),
      },
    );
    expect(outcome).toEqual({ kind: "unavailable", reason: "provider_rejected" });
  });

  it("keeps an overloaded provider in the transient band", async () => {
    const outcome = await classifyPrivateConditionOutcome(
      { text: "I would accept JPY 8 million per year" },
      {
        classify: failing(
          new APICallError({
            message: "Overloaded",
            url: "https://api.anthropic.com/v1/messages",
            requestBodyValues: {},
            statusCode: 529,
            isRetryable: true,
          }),
        ),
      },
    );
    expect(outcome).toEqual({ kind: "unavailable", reason: "model_error" });
  });

  it("names a timeout as its own transient reason", async () => {
    const outcome = await classifyPrivateConditionOutcome(
      { text: "I would accept JPY 8 million per year" },
      { classify: failing(Object.assign(new Error("aborted"), { name: "TimeoutError" })) },
    );
    expect(outcome).toEqual({ kind: "unavailable", reason: "timeout" });
  });

  it("names an out-of-vocabulary answer as invalid model output", async () => {
    const outcome = await classifyPrivateConditionOutcome(
      { text: "A great company culture" },
      { classify: vi.fn(async () => ({ ...AUTO_RESULT, classification: "subjective" as const })) },
    );
    expect(outcome).toEqual({ kind: "unavailable", reason: "invalid_model_output" });
  });

  it("returns the parsed result when the seam succeeds", async () => {
    const outcome = await classifyPrivateConditionOutcome(
      { text: "I would accept JPY 8 million per year" },
      { classify: vi.fn(async () => AUTO_RESULT) },
    );
    expect(outcome).toEqual({ kind: "classified", value: AUTO_RESULT });
  });
});
