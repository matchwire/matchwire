import { describe, expect, it } from "vitest";
import { interpretSearchQueryPrompt } from "./interpret-search-query";

describe("interpretSearchQueryPrompt", () => {
  it("embeds the query and the locale, and keeps the closed vocabularies", () => {
    const prompt = interpretSearchQueryPrompt({
      query: "東京でフルリモートのSRE 年収800万",
      locale: "ja",
    });
    expect(prompt).toContain("Query:\n東京でフルリモートのSRE 年収800万");
    expect(prompt).toContain("The user's UI locale is ja");
    // The closed vocabularies ride in the prompt itself so no identifier can be
    // invented outside them.
    expect(prompt).toContain("ISO 3166-1 alpha-2");
    expect(prompt).toContain("remote_only");
    expect(prompt).toContain("FULL_TIME");
    // The answer shape carries both skill fields (ADR-0242).
    expect(prompt).toContain(
      '{"occupationTerms":[],"markedSkillTerms":[],"skillTerms":[],"locationCodes":[],"salaries":[],"officeLevels":[],"employment":[],"residual":""}',
    );
  });
});
