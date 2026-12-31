import { describe, expect, it } from "vitest";
import { extractImportFragmentPrompt } from "./extract-import-fragment";

const VARS = { shortMax: 256, mediumMax: 512, entryTextMax: 2000, summaryMax: 2000 };

describe("extractImportFragmentPrompt", () => {
  it("interpolates every shared write-boundary ceiling (ADR-0153)", () => {
    const prompt = extractImportFragmentPrompt(VARS);
    expect(prompt).toContain("one-line values 256");
    expect(prompt).toContain("course items 512");
    expect(prompt).toContain("prose 2000");
    expect(prompt).toContain("within 2000 characters");
    expect(prompt).not.toContain("{{");
  });

  it("states the language shape and the 5-tier ladder (ADR-0174)", () => {
    const prompt = extractImportFragmentPrompt(VARS);
    expect(prompt).toContain('"languages":[{"language","fluency"}]');
    expect(prompt).toContain('"basic" < "daily" < "business" < "fluent" < "native"');
    // The deprecated axes never appear in the requested shape.
    expect(prompt).not.toContain("cefr");
    expect(prompt).not.toContain('"jlpt"');
  });

  it("states the education shape and the ordered ladder (ADR-0176)", () => {
    const prompt = extractImportFragmentPrompt(VARS);
    expect(prompt).toContain('"education":[{"institution","area","studyType","level"');
    expect(prompt).toContain('"high_school" < "associate" < "bachelor" < "master" < "doctorate"');
  });
});
