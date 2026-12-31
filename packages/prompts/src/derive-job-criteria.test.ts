import { describe, expect, it } from "vitest";
import { deriveJobCriteriaPrompt } from "./derive-job-criteria";

const vars = {
  meetCriteria: "Meet candidates who explain design decisions in their own words",
  declineCriteria: "Decline candidates seeking management only",
  maxCriteria: "8",
  locale: "ja",
};

describe("deriveJobCriteriaPrompt", () => {
  it("embeds both fields, the ceiling and the locale", () => {
    const prompt = deriveJobCriteriaPrompt(vars);
    expect(prompt).toContain(
      "MEET field (may be empty):\nMeet candidates who explain design decisions in their own words",
    );
    expect(prompt).toContain(
      "DECLINE field (may be empty):\nDecline candidates seeking management only",
    );
    expect(prompt).toContain("at most 8 criteria");
    expect(prompt).toContain('the language of locale "ja"');
  });
});
