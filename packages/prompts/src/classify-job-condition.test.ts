import { describe, expect, it } from "vitest";
import { classifyJobConditionPrompt } from "./classify-job-condition";

const vars = {
  conditionText: "Exclude candidates seeking more than JPY 15,000,000 a year",
  protectedCategories: "age, gender, nationality or ethnicity",
};

describe("classifyJobConditionPrompt", () => {
  it("embeds the condition and the injected protected-category canon", () => {
    const prompt = classifyJobConditionPrompt(vars);
    expect(prompt).toContain(
      "The condition:\nExclude candidates seeking more than JPY 15,000,000 a year",
    );
    expect(prompt).toContain("in any of these categories: age, gender, nationality or ethnicity.");
  });

  it("states the closed vocabulary: five classifications, ONE effect, protected wins", () => {
    const prompt = classifyJobConditionPrompt(vars);
    for (const classification of ["protected", "auto", "subjective", "ambiguous", "unsupported"]) {
      expect(prompt).toContain(`"${classification}"`);
    }
    expect(prompt).toContain('{"when": [...]} — the candidate is excluded');
    // The answer model refuses an effect field and concept tags, so the prompt asks for neither.
    for (const absent of ["relax_salary", "relax_workstyle", "relax_location", "kind", "Tags"]) {
      expect(prompt).not.toContain(absent);
    }
    expect(prompt).toContain("This wins over EVERYTHING");
    expect(prompt).toContain('set "rule" to null for every other classification');
  });
});
