import { describe, expect, it } from "vitest";
import { extractJobImportPrompt } from "./extract-job-import";

describe("extractJobImportPrompt", () => {
  it("keeps the closed four-section description vocabulary and refuses free section names", () => {
    const prompt = extractJobImportPrompt();
    expect(prompt).toContain('"### 事業とプロダクト", "### チームについて", "### 選考の進み方",');
    expect(prompt).toContain('"### 待遇と制度"');
    expect(prompt).toContain("never any other heading, never a free section name");
  });

  it("states the JSON-only answer contract and the fragment shape", () => {
    const prompt = extractJobImportPrompt();
    expect(prompt).toContain(
      "Answer with ONE JSON object and nothing else (no prose, no code fence).",
    );
    expect(prompt).toContain(
      '{"description":"markdown","skillsRequired":["…"],"skillsPreferred":["…"],',
    );
    expect(prompt).toContain('"meetCriteria":"…","declineCriteria":"…","salaryLatitude":"…",');
    expect(prompt).toContain('"talkingPoints":"…","openQuestions":["…"]}');
    expect(prompt).toContain("Shape (every key optional; omit what the text does not support):");
  });

  it("is a static template with no unrendered variables", () => {
    expect(extractJobImportPrompt()).not.toContain("{{");
  });
});
