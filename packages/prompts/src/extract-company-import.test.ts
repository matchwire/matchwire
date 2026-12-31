import { describe, expect, it } from "vitest";
import { extractCompanyImportPrompt } from "./extract-company-import";

describe("extractCompanyImportPrompt", () => {
  it("keeps the closed intro heading vocabulary and forbids other headings", () => {
    const prompt = extractCompanyImportPrompt();
    expect(prompt).toContain('"### どんな会社か", "### 大切にしていること", "### 働く環境"');
    expect(prompt).toContain("never any other heading");
  });

  it("states the JSON-only answer contract and the fragment shape", () => {
    const prompt = extractCompanyImportPrompt();
    expect(prompt).toContain(
      "Answer with ONE JSON object and nothing else (no prose, no code fence).",
    );
    expect(prompt).toContain(
      '{"intro":"markdown","facts":[{"label","value"}],"links":[{"label","url"}]}',
    );
    expect(prompt).toContain("Shape (every key optional; omit what the text does not support):");
  });

  it("is a static template with no unrendered variables", () => {
    expect(extractCompanyImportPrompt()).not.toContain("{{");
  });
});
