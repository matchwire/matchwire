import { companyImportFragmentSchema, jobImportFragmentSchema } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { orgDraftEntryCount, parseOrgExtractedAnswer } from "./process-org-import-source";

/** The org import's answer reading and entry count; the worker is the integration lane's. */

const companyFragment = companyImportFragmentSchema.parse({
  intro: "### About us\nWe build instrumentation SaaS.",
  facts: [{ label: "Office", value: "Tokyo" }],
});
const jobFragment = jobImportFragmentSchema.parse({
  description: "### Business and product\nWe simplify month-end closing.",
  skillsRequired: ["Experience closing monthly accounts independently"],
  meetCriteria: "Always meet applicants who handled monthly closing independently",
  openQuestions: ["How often can I work remotely?"],
});

describe("parseOrgExtractedAnswer (pure)", () => {
  it("repairs scheme-less link URLs and drops unrepairable link entries", () => {
    const answer = JSON.stringify({
      intro: "### About us\n\nA payments infrastructure company.",
      links: [
        { label: "Careers page", url: "acme.example.com/careers" },
        { label: "Company website", url: "Unknown destination" },
        { label: "X", url: "https://x.com/acme" },
      ],
    });
    const fragment = parseOrgExtractedAnswer(companyImportFragmentSchema, answer);
    expect(fragment.links).toEqual([
      { label: "Careers page", url: "https://acme.example.com/careers" },
      { label: "X", url: "https://x.com/acme" },
    ]);
  });

  it("drops the links key entirely when no entry survives (min(1))", () => {
    const answer = JSON.stringify({
      facts: [{ label: "Founded", value: "2020" }],
      links: [{ label: "Company website", url: "Unknown destination" }],
    });
    const fragment = parseOrgExtractedAnswer(companyImportFragmentSchema, answer);
    expect(fragment.facts).toHaveLength(1);
    expect(fragment.links).toBeUndefined();
  });

  it("passes url-free job-face answers through unchanged", () => {
    const fragment = parseOrgExtractedAnswer(
      jobImportFragmentSchema,
      '{"skillsRequired":["Go"],"skillsPreferred":["AWS"]}',
    );
    expect(fragment).toEqual({ skillsRequired: ["Go"], skillsPreferred: ["AWS"] });
  });
});

describe("orgDraftEntryCount", () => {
  it("orgDraftEntryCount counts like the web tier's draftEntryCount on the shared fixtures", () => {
    // intro + 1 fact; description + skillsRequired + meetCriteria + 1 open question.
    expect(orgDraftEntryCount("company", companyFragment)).toBe(2);
    expect(orgDraftEntryCount("job", jobFragment)).toBe(4);
    expect(orgDraftEntryCount("company", {})).toBe(0);
    expect(orgDraftEntryCount("job", {})).toBe(0);
    expect(
      orgDraftEntryCount("company", {
        links: [{ label: "Recruiting", url: "https://example.com/r" }],
      }),
    ).toBe(1);
  });
});
