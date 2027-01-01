import {
  CANDIDATE_PROFILE_VERSION,
  candidateProfileSchema,
  type JobPosting,
  jobPostingSchema,
  JOB_POSTING_VERSION,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { jobMatchProjection, personMatchProjection } from "./match-relevant-projection";

/**
 * The job-side projection reads only the requirement and offered-term axes.
 * The employer contact is a declaration beside them (ADR-0216): editing it
 * must never lapse a requirements_unmet decline.
 */
const posting: JobPosting = jobPostingSchema.parse({
  schemaVersion: JOB_POSTING_VERSION,
  title: "Founding Engineer",
  description: "Help build the AI-native talent marketplace.",
  hiringOrganization: { name: "matchwire" },
  jobLocation: "JP-13",
  remote: "hybrid",
  baseSalary: { currency: "JPY", min: 8_000_000, max: 14_000_000, unit: "YEAR" },
  skillRequirements: [{ name: "TypeScript", necessity: "required" }],
});

describe("jobMatchProjection — contact is not matching-relevant (ADR-0216)", () => {
  it("adding, changing or removing a contact leaves the projection byte-identical", () => {
    const base = jobMatchProjection(posting);
    expect(jobMatchProjection({ ...posting, contact: { phone: "03-1234-5678" } })).toBe(base);
    expect(
      jobMatchProjection({
        ...posting,
        contact: { email: "hr@example.com", note: "Direct recruiting contact" },
      }),
    ).toBe(base);
    expect(base).not.toContain("03-1234-5678");
  });

  it("adding, changing or removing the employer address leaves the projection byte-identical", () => {
    const base = jobMatchProjection(posting);
    const at = (address: string) => ({
      ...posting,
      hiringOrganization: { ...posting.hiringOrganization, address },
    });
    expect(
      jobMatchProjection(at("10F Marunouchi Building, 1-1-1 Marunouchi, Chiyoda, Tokyo")),
    ).toBe(base);
    expect(jobMatchProjection(at("1-1-1 Umeda, Kita, Osaka"))).toBe(base);
    expect(base).not.toContain("Marunouchi");
  });

  it("a matching-relevant edit still moves the projection — the pin is not vacuous", () => {
    expect(jobMatchProjection({ ...posting, remote: "full" })).not.toBe(
      jobMatchProjection(posting),
    );
  });
});

/**
 * An occupation reference is a number (ADR-0237); its `name` is display
 * material a page fills in the viewer's language and an editor round-trips.
 * A name that changed language — or that the tidy rewrote — is not a
 * matching-relevant change on either side; a different number is.
 */
describe("occupation references project by number only", () => {
  const sre = "00000000-0000-4000-8000-00000000a001";
  const platform = "00000000-0000-4000-8000-00000000a002";

  it("job side: renaming a reference leaves the projection byte-identical; a new number moves it", () => {
    const named = (name: string): JobPosting => ({
      ...posting,
      occupations: [{ id: sre, name }],
    });
    const base = jobMatchProjection(named("sre"));
    expect(jobMatchProjection(named("サイト信頼性エンジニア"))).toBe(base);
    expect(jobMatchProjection(named("site reliability engineer"))).toBe(base);
    expect(base).not.toContain("sre");
    expect(
      jobMatchProjection({ ...posting, occupations: [{ id: platform, name: "sre" }] }),
    ).not.toBe(base);
    expect(jobMatchProjection({ ...posting, occupations: [{ id: sre }] })).toBe(base);
  });

  it("omitting desired occupations and listing none express the same preference", () => {
    const profile = { schemaVersion: CANDIDATE_PROFILE_VERSION, basics: { name: "Candidate" } };
    const omitted = candidateProfileSchema.parse(profile);
    const empty = candidateProfileSchema.parse({ ...profile, desiredOccupations: [] });
    expect(personMatchProjection(empty)).toBe(personMatchProjection(omitted));
  });

  it("person side: the same rule over desiredOccupations", () => {
    const resume = (occupations: Array<{ id: string; name?: string }>) =>
      candidateProfileSchema.parse({
        schemaVersion: CANDIDATE_PROFILE_VERSION,
        basics: { name: "Candidate" },
        desiredOccupations: occupations,
      });
    const base = personMatchProjection(resume([{ id: sre, name: "sre" }]));
    expect(personMatchProjection(resume([{ id: sre, name: "網站可靠性工程師" }]))).toBe(base);
    expect(personMatchProjection(resume([{ id: sre }]))).toBe(base);
    expect(personMatchProjection(resume([{ id: platform, name: "sre" }]))).not.toBe(base);
    expect(personMatchProjection(resume([{ id: sre }, { id: platform }]))).not.toBe(base);
    expect(personMatchProjection(resume([]))).not.toBe(base);
  });
});
