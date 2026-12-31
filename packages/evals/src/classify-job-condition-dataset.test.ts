import { describe, expect, it } from "vitest";
import {
  classifyJobConditionGoldenCaseSchema,
  classifyJobConditionGoldenCases,
} from "./classify-job-condition-dataset";

describe("classify_job_condition golden dataset", () => {
  it("holds at least 12 cases with unique ids", () => {
    expect(classifyJobConditionGoldenCases.length).toBeGreaterThanOrEqual(12);
    const ids = classifyJobConditionGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("pins the spec's two example sentences' rule essentials deterministically", () => {
    const salary = classifyJobConditionGoldenCases.find(
      (goldenCase) => goldenCase.conditionText === "年収の希望が1500万円を超える方は対象外",
    );
    expect(salary?.mustContain).toEqual(
      expect.arrayContaining(['"auto"', '"annualSalary"', "15000000"]),
    );
    const remote = classifyJobConditionGoldenCases.find(
      (goldenCase) => goldenCase.conditionText === "フルリモート希望の方は対象外",
    );
    expect(remote?.mustContain).toEqual(expect.arrayContaining(['"auto"', '"remote"', '"full"']));
  });

  it("carries a protected-priority case where a compilable clause must still lose", () => {
    const mixed = classifyJobConditionGoldenCases.find((goldenCase) =>
      goldenCase.mustContain.includes('"protected"'),
    );
    expect(mixed).toBeDefined();
  });

  it("never pins a relax kind, `reject` or concept tags — a job rule names no effect", () => {
    for (const goldenCase of classifyJobConditionGoldenCases) {
      expect(goldenCase.mustContain.join(" ")).not.toMatch(/relax_|reject/);
      expect(goldenCase.rubric).not.toMatch(/\bkind\b|conceptTag/);
    }
  });

  it("rejects a case with an empty conditionText", () => {
    expect(
      classifyJobConditionGoldenCaseSchema.safeParse({
        id: "x",
        conditionText: "",
        mustContain: ["y"],
        rubric: "z",
      }).success,
    ).toBe(false);
  });
});
