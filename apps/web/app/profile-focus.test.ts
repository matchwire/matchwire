import type { CandidateSuggestion } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { suggestionHref } from "./components/candidate-suggestions";
import { focusAnchorId, parseProfileFocus } from "./profile-focus";

/**
 * The profile deep-link contract consists of the pure parser, DOM anchor map,
 * and suggestion-to-href projection used by one-click guidance.
 */

const params = (search: string) => new URLSearchParams(search);

describe("parseProfileFocus", () => {
  it("parses known section ids and rejects garbage (no-op, never an error)", () => {
    expect(parseProfileFocus(params("focus=basics"))).toEqual({
      kind: "section",
      sectionId: "basics",
    });
    expect(parseProfileFocus(params("focus=work"))).toEqual({
      kind: "section",
      sectionId: "work",
    });
    expect(parseProfileFocus(params(""))).toBeNull();
    expect(parseProfileFocus(params("focus=nonsense"))).toBeNull();
    // The removed rewrite card's entry deep link (focus=work.<index>&rewrite=1)
    // degrades to a no-op, never an error (ADR-0160).
    expect(parseProfileFocus(params("focus=work.0"))).toBeNull();
    expect(parseProfileFocus(params("focus=work.2&rewrite=1"))).toBeNull();
  });
});

describe("focusAnchorId", () => {
  it("maps meter rows onto the section that edits them", () => {
    expect(focusAnchorId({ kind: "section", sectionId: "work" })).toBe("section-work");
    expect(focusAnchorId({ kind: "section", sectionId: "education" })).toBe("section-education");
    expect(focusAnchorId({ kind: "section", sectionId: "proficiency" })).toBe("section-skills");
    // certificates needs no special case since the extras alias retired: the default branch lands
    // on the section's own anchor.
    expect(focusAnchorId({ kind: "section", sectionId: "certificates" })).toBe(
      "section-certificates",
    );
  });
});

describe("one-click suggestionHref", () => {
  const base: Omit<CandidateSuggestion, "target"> = {
    ruleKey: "skills_empty",
    factName: null,
    sourceEvent: {
      occurredAt: new Date("2026-07-03T09:00:00Z"),
      jobId: "33333333-3333-4333-8333-333333333333",
      threadId: null,
      count: 1,
    },
    sourceRef: "skills",
  };

  it("routes /conditions-owned sections to /conditions, others to /profile?focus=", () => {
    expect(suggestionHref({ ...base, target: { sectionId: "work" } })).toBe("/profile?focus=work");
    expect(suggestionHref({ ...base, target: { sectionId: "mobility" } })).toBe("/conditions");
    expect(suggestionHref({ ...base, target: { sectionId: "desiredSalary" } })).toBe("/conditions");
    expect(suggestionHref({ ...base, target: { sectionId: "basics" } })).toBe(
      "/profile?focus=basics",
    );
  });

  it("the requirement facts' sections ride the same rule", () => {
    const unanswered: Omit<CandidateSuggestion, "target"> = {
      ruleKey: "skill_proficiency_missing",
      factName: "Go",
      sourceEvent: {
        occurredAt: new Date("2026-07-03T09:00:00Z"),
        jobId: "11111111-1111-4111-8111-111111111111",
        threadId: null,
        count: 1,
      },
      sourceRef: "proficiency:go",
    };
    for (const [sectionId, href] of [
      ["languages", "/profile?focus=languages"],
      ["education", "/profile?focus=education"],
      ["certificates", "/profile?focus=certificates"],
      ["skills", "/profile?focus=skills"],
      ["proficiency", "/profile?focus=proficiency"],
      ["desiredSalary", "/conditions"],
    ] as const) {
      expect(suggestionHref({ ...unanswered, target: { sectionId } })).toBe(href);
    }
  });
});
