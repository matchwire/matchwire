import { describe, expect, it } from "vitest";
import { classifyPrivateConditionPrompt } from "./classify-private-condition";

const vars = {
  conditionText: "I can accept JPY 8,000,000 a year for engineering roles",
  protectedCategories: "age, gender, nationality or ethnicity",
};

describe("classifyPrivateConditionPrompt", () => {
  it("embeds the condition and the injected protected-category canon", () => {
    const prompt = classifyPrivateConditionPrompt(vars);
    expect(prompt).toContain(
      "The condition:\nI can accept JPY 8,000,000 a year for engineering roles",
    );
    expect(prompt).toContain("in any of these categories: age, gender, nationality or ethnicity.");
  });

  it("states the closed vocabulary: five classifications, two effects, protected wins", () => {
    const prompt = classifyPrivateConditionPrompt(vars);
    for (const classification of ["protected", "auto", "subjective", "ambiguous", "unsupported"]) {
      expect(prompt).toContain(`"${classification}"`);
    }
    for (const kind of ["relax_salary", "relax_workstyle", "relax_location", "reject"]) {
      expect(prompt).toContain(`"${kind}"`);
    }
    expect(prompt).toContain("This wins over EVERYTHING");
    expect(prompt).toContain('set "rule" to null for every other classification');
  });
});
