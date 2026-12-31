import { describe, expect, it } from "vitest";
import {
  EVALUATION_ASPECT_MAX_LENGTH,
  EVALUATION_ASPECT_OPTION_MAX_LENGTH,
  EVALUATION_ASPECT_OPTIONS_MAX,
  EVALUATION_ASPECT_OPTIONS_MIN,
  EVALUATION_ASPECTS_MAX,
  type JobEvalAspect,
  jobEvalAspectSchema,
  jobEvaluationFormSchema,
} from "./evaluation-form";

const text = (label: string, required = false): JobEvalAspect => ({
  type: "text",
  label,
  required,
});
const choice = (label: string, options: string[]): JobEvalAspect => ({
  type: "choice",
  label,
  required: false,
  options,
});

describe("jobEvalAspectSchema", () => {
  it("trims the label and holds its 1–60 ceiling", () => {
    expect(jobEvalAspectSchema.parse(text("  Orientation  "))).toEqual(text("Orientation"));
    expect(jobEvalAspectSchema.safeParse(text("   ")).success).toBe(false);
    expect(
      jobEvalAspectSchema.safeParse(text("€".repeat(EVALUATION_ASPECT_MAX_LENGTH))).success,
    ).toBe(true);
    expect(
      jobEvalAspectSchema.safeParse(text("a".repeat(EVALUATION_ASPECT_MAX_LENGTH + 1))).success,
    ).toBe(false);
  });

  it.each(["choice", "multi"] as const)("%s carries 2–5 distinct trimmed options", (type) => {
    const withOptions = (options: string[]) =>
      jobEvalAspectSchema.safeParse({ type, label: "Criterion", required: false, options });
    // 1 option and 6 options refuse; the bounds themselves pass.
    expect(withOptions(["Only one"]).success).toBe(false);
    expect(
      withOptions(
        Array.from({ length: EVALUATION_ASPECT_OPTIONS_MAX + 1 }, (_o, i) => `Option ${i}`),
      ).success,
    ).toBe(false);
    expect(
      withOptions(Array.from({ length: EVALUATION_ASPECT_OPTIONS_MIN }, (_o, i) => `Option ${i}`))
        .success,
    ).toBe(true);
    expect(
      withOptions(Array.from({ length: EVALUATION_ASPECT_OPTIONS_MAX }, (_o, i) => `Option ${i}`))
        .success,
    ).toBe(true);
    // Options trim; duplicates WITHIN the question refuse (whitespace-only difference included).
    const trimmed = jobEvalAspectSchema.parse({
      type,
      label: "Criterion",
      required: false,
      options: [" Yes ", "No"],
    });
    expect(trimmed).toMatchObject({ options: ["Yes", "No"] });
    expect(withOptions(["Yes", " Yes "]).success).toBe(false);
    expect(withOptions(["€".repeat(EVALUATION_ASPECT_OPTION_MAX_LENGTH), "Other"]).success).toBe(
      true,
    );
    expect(
      withOptions(["a".repeat(EVALUATION_ASPECT_OPTION_MAX_LENGTH + 1), "Other"]).success,
    ).toBe(false);
    expect(withOptions(["", "Other"]).success).toBe(false);
  });

  it("refuses the options KEY on a text aspect, a missing options on choice/multi, and unknown keys", () => {
    expect(
      jobEvalAspectSchema.safeParse({
        type: "text",
        label: "Criterion",
        required: false,
        options: [],
      }).success,
    ).toBe(false);
    expect(
      jobEvalAspectSchema.safeParse({
        type: "text",
        label: "Criterion",
        required: false,
        options: ["Yes", "No"],
      }).success,
    ).toBe(false);
    expect(
      jobEvalAspectSchema.safeParse({ type: "choice", label: "Criterion", required: false })
        .success,
    ).toBe(false);
    expect(
      jobEvalAspectSchema.safeParse({ type: "multi", label: "Criterion", required: false }).success,
    ).toBe(false);
    expect(jobEvalAspectSchema.safeParse({ ...text("Criterion"), weight: 2 }).success).toBe(false);
    expect(jobEvalAspectSchema.safeParse({ type: "number", label: "Criterion" }).success).toBe(
      false,
    );
  });

  it("keeps required as a plain boolean, never defaulted", () => {
    expect(jobEvalAspectSchema.parse(text("Criterion", true)).required).toBe(true);
    expect(jobEvalAspectSchema.safeParse({ type: "text", label: "Criterion" }).success).toBe(false);
  });
});

describe("jobEvaluationFormSchema", () => {
  it("accepts the empty form and preserves each lane's array order", () => {
    expect(jobEvaluationFormSchema.parse({ doc: [], interview: [] })).toEqual({
      doc: [],
      interview: [],
    });
    const interview = [
      text("Orientation"),
      choice("Depth of experience", ["Yes", "No"]),
      text("Collaboration"),
    ];
    const parsed = jobEvaluationFormSchema.parse({
      doc: [text("Consistent work history")],
      interview,
    });
    expect(parsed.interview.map((aspect) => aspect.label)).toEqual([
      "Orientation",
      "Depth of experience",
      "Collaboration",
    ]);
    expect(parsed.doc.map((aspect) => aspect.label)).toEqual(["Consistent work history"]);
  });

  it("holds each lane at the ceiling and refuses the 11th", () => {
    const lane = Array.from({ length: EVALUATION_ASPECTS_MAX }, (_a, i) => text(`Criterion ${i}`));
    expect(jobEvaluationFormSchema.safeParse({ doc: lane, interview: lane }).success).toBe(true);
    expect(
      jobEvaluationFormSchema.safeParse({ doc: [], interview: [...lane, text("Eleventh option")] })
        .success,
    ).toBe(false);
  });

  it("refuses a duplicate label within a lane (whitespace-only difference included), allows the same label across lanes", () => {
    const result = jobEvaluationFormSchema.safeParse({
      doc: [],
      interview: [text("Collaboration"), text(" Collaboration ")],
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues[0]?.path).toEqual(["interview", 1, "label"]);
    }
    expect(
      jobEvaluationFormSchema.safeParse({
        doc: [text("Collaboration")],
        interview: [text("Collaboration")],
      }).success,
    ).toBe(true);
  });

  it("refuses unknown keys and the old string[] shape", () => {
    expect(jobEvaluationFormSchema.safeParse({ doc: [], interview: [], aspects: [] }).success).toBe(
      false,
    );
    expect(jobEvaluationFormSchema.safeParse({ aspects: ["Collaboration"] }).success).toBe(false);
    expect(
      jobEvaluationFormSchema.safeParse({ doc: [], interview: ["Collaboration"] }).success,
    ).toBe(false);
  });
});
