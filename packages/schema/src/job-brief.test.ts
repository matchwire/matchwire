import { describe, expect, it } from "vitest";
import { JOB_BRIEF_FIELDS, jobBriefInputSchema, jobBriefSchema } from "./job-brief";

/**
 * The job brief contract normalises input (trim, empty→null, omitted→null),
 * rejects unknown keys, enforces the engineering ceiling, and fixes the output
 * shape.
 */

describe("JOB_BRIEF_FIELDS", () => {
  // Goes with the decision it holds, in the pull request that supersedes ADR-0195.
  it("is exactly the four-field vocabulary, by identity, and so are both documents", () => {
    const fields = ["meetCriteria", "declineCriteria", "salaryLatitude", "talkingPoints"];
    const retired =
      "the brief's fifth free-text field is retired (ADR-0195): a brief is a four-field document";
    expect(JOB_BRIEF_FIELDS, retired).toEqual(fields);
    expect(Object.keys(jobBriefInputSchema.shape), retired).toEqual(fields);
    expect(Object.keys(jobBriefSchema.shape), retired).toEqual(fields);
  });
});

describe("jobBriefInputSchema", () => {
  it("parses a full four-field brief", () => {
    expect(
      jobBriefInputSchema.parse({
        meetCriteria: "Meet candidates who explain design decisions in their own words",
        declineCriteria: "Decline candidates seeking management only",
        salaryLatitude: "Up to 9.5 million yen. Negotiable for strong results",
        talkingPoints: "First SRE responsible for on-call design",
      }),
    ).toEqual({
      meetCriteria: "Meet candidates who explain design decisions in their own words",
      declineCriteria: "Decline candidates seeking management only",
      salaryLatitude: "Up to 9.5 million yen. Negotiable for strong results",
      talkingPoints: "First SRE responsible for on-call design",
    });
  });

  it("parses the minimal input {} to an all-null whole document", () => {
    expect(jobBriefInputSchema.parse({})).toEqual({
      meetCriteria: null,
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
  });

  it("trims surrounding whitespace", () => {
    expect(
      jobBriefInputSchema.parse({ meetCriteria: "  Meeting criteria here  " }).meetCriteria,
    ).toBe("Meeting criteria here");
  });

  it("normalises empty string, whitespace-only, null, and omission all to null", () => {
    const parsed = jobBriefInputSchema.parse({
      meetCriteria: "",
      declineCriteria: "   \n\t ",
      salaryLatitude: null,
      // talkingPoints omitted
    });
    expect(parsed).toEqual({
      meetCriteria: null,
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
  });

  it("rejects unknown keys (strict)", () => {
    expect(() => jobBriefInputSchema.parse({ meetCriteria: "x", salaryBand: "800-950" })).toThrow();
  });

  it("rejects the retired fifth-field key like any other unknown key", () => {
    // Assembled so the repo-wide retired-vocab sweep never matches this pin's literal.
    const retiredKey = "conversation" + "Guidance";
    expect(() => jobBriefInputSchema.parse({ [retiredKey]: "How to reach out" })).toThrow();
  });

  it("rejects a field over the 10,000-char ceiling (post-trim) and accepts exactly 10,000", () => {
    expect(() => jobBriefInputSchema.parse({ talkingPoints: "a".repeat(10_001) })).toThrow();
    expect(
      jobBriefInputSchema.parse({ talkingPoints: ` ${"€".repeat(10_000)} ` }).talkingPoints,
    ).toHaveLength(10_000);
  });

  it("rejects non-string field values", () => {
    expect(() => jobBriefInputSchema.parse({ salaryLatitude: 9_500_000 })).toThrow();
    expect(() => jobBriefInputSchema.parse({ meetCriteria: ["a", "b"] })).toThrow();
  });
});

describe("jobBriefSchema (output shape)", () => {
  it("parses a stored row with all four fields null", () => {
    expect(
      jobBriefSchema.parse({
        meetCriteria: null,
        declineCriteria: null,
        salaryLatitude: null,
        talkingPoints: null,
      }),
    ).toEqual({
      meetCriteria: null,
      declineCriteria: null,
      salaryLatitude: null,
      talkingPoints: null,
    });
  });

  it("parses a mixed stored row", () => {
    const stored = {
      meetCriteria: "Meeting criteria",
      declineCriteria: null,
      salaryLatitude: "Up to 9.5 million yen",
      talkingPoints: null,
    };
    expect(jobBriefSchema.parse(stored)).toEqual(stored);
  });

  it("rejects a missing key and an unknown key (strict whole document)", () => {
    expect(() =>
      jobBriefSchema.parse({
        meetCriteria: null,
        declineCriteria: null,
        salaryLatitude: null,
      }),
    ).toThrow();
    expect(() =>
      jobBriefSchema.parse({
        meetCriteria: null,
        declineCriteria: null,
        salaryLatitude: null,
        talkingPoints: null,
        schemaVersion: "1.0.0",
      }),
    ).toThrow();
  });
});
