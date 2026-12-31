import { describe, expect, it } from "vitest";
import {
  classifyPrivateConditionGoldenCaseSchema,
  classifyPrivateConditionGoldenCases,
} from "./classify-private-condition-dataset";

describe("classify_private_condition golden dataset", () => {
  it("holds at least 12 cases with unique ids", () => {
    expect(classifyPrivateConditionGoldenCases.length).toBeGreaterThanOrEqual(12);
    const ids = classifyPrivateConditionGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("pins the two mock sentences' rule essentials deterministically (axis/effect)", () => {
    const relax = classifyPrivateConditionGoldenCases.find(
      (goldenCase) => goldenCase.conditionText === "エンジニア職なら年収800万円でも可",
    );
    expect(relax?.mustContain).toEqual(
      expect.arrayContaining(['"auto"', '"relax_salary"', "8000000"]),
    );
    const reject = classifyPrivateConditionGoldenCases.find(
      (goldenCase) => goldenCase.conditionText === "フルリモートでない求人は断る",
    );
    expect(reject?.mustContain).toEqual(expect.arrayContaining(['"auto"', '"reject"', '"remote"']));
  });

  it("carries a protected-priority case where a compilable clause must still lose", () => {
    const mixed = classifyPrivateConditionGoldenCases.find((goldenCase) =>
      goldenCase.mustContain.includes('"protected"'),
    );
    expect(mixed).toBeDefined();
  });

  it("rejects a case with an empty conditionText", () => {
    expect(
      classifyPrivateConditionGoldenCaseSchema.safeParse({
        id: "x",
        conditionText: "",
        mustContain: ["y"],
        rubric: "z",
      }).success,
    ).toBe(false);
  });
});
