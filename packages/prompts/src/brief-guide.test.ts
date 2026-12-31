import { describe, expect, it } from "vitest";
import { briefGuidePrompt } from "./brief-guide";

const vars = {
  meetCriteria: "Meet anyone who has closed monthly accounts alone",
  declineCriteria: "Decline people without approval workflow experience",
  salaryLatitude: "Up to JPY 7 million for an immediate contributor",
  talkingPoints: "Brought audit support in-house",
  publicSalary: "JPY 5000000-6000000 per YEAR",
  locale: "ja",
};

describe("briefGuidePrompt", () => {
  it("embeds the four brief fields, the public salary line, and the locale", () => {
    const prompt = briefGuidePrompt(vars);
    expect(prompt).toContain(
      "MEET (whom the company decides to meet):\nMeet anyone who has closed monthly accounts alone",
    );
    expect(prompt).toContain("Decline people without approval workflow experience");
    expect(prompt).toContain("Up to JPY 7 million for an immediate contributor");
    expect(prompt).toContain("Brought audit support in-house");
    expect(prompt).toContain("PUBLIC POSTING SALARY (as published):\nJPY 5000000-6000000 per YEAR");
    expect(prompt).toContain('the language of locale "ja"');
  });

  it("fixes the five points and the closed status vocabulary", () => {
    const prompt = briefGuidePrompt(vars);
    for (const point of [
      "meetConcrete",
      "declineSafe",
      "salaryConsistent",
      "talkingGrounded",
      "unknownsListed",
    ]) {
      expect(prompt).toContain(`"${point}"`);
    }
    expect(prompt).toContain('status is "ok", "attention", or "unknown"');
  });
});
