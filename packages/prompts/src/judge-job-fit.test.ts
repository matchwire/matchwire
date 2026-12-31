import { describe, expect, it } from "vitest";
import { judgeJobFitPrompt } from "./judge-job-fit";

const vars = {
  criteria: "- [meet] meet-1: Can explain design choices in their own words",
  materials: "- [profile] profile:summary: Seven years as an SRE leading infrastructure design.",
  locale: "ja",
};

describe("judgeJobFitPrompt", () => {
  it("embeds the criteria list, the material list and the locale", () => {
    const prompt = judgeJobFitPrompt(vars);
    expect(prompt).toContain("- [meet] meet-1: Can explain design choices in their own words");
    expect(prompt).toContain(
      "- [profile] profile:summary: Seven years as an SRE leading infrastructure design.",
    );
    expect(prompt).toContain('the language of locale "ja"');
  });

  it("maps a decline criterion through 'does the condition apply' before the verdict", () => {
    const prompt = judgeJobFitPrompt(vars);
    // A negated decline-condition is a double negative: the applies-or-not answer is decided first.
    expect(prompt).toContain('For a kind "decline" criterion, decide in two steps');
    expect(prompt).toContain(
      'clearly applies → "against"; clearly does NOT apply → "supports"; not stated → "unknown"',
    );
    expect(prompt).toContain('the verdict is never "is this sentence true of the candidate"');
    // The worked example is a decline-condition the material denies, answered "supports".
    expect(prompt).toContain(
      'shows the condition does NOT apply, so the verdict is "supports", with that material as the evidence',
    );
  });
});
