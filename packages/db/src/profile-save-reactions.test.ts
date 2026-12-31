import { CANDIDATE_PROFILE_VERSION, type CandidateProfile } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { fitReportMaterialsChanged } from "./profile-save-reactions";

const resume = (overrides: Partial<CandidateProfile> = {}): CandidateProfile => ({
  schemaVersion: CANDIDATE_PROFILE_VERSION,
  basics: { name: "Hana Smith", label: "Backend Engineer" },
  work: [{ name: "ACME Ltd.", position: "Senior Engineer", provenance: "provided" }],
  skills: [{ name: "TypeScript", provenance: "provided" }],
  education: [
    { institution: "University of Tokyo", area: "Computer science", provenance: "provided" },
  ],
  mobility: "actively_looking",
  ...overrides,
});

describe("fitReportMaterialsChanged — the condition itself", () => {
  it("is false for an identical document and for provenance-only differences, true once a material's text moves", () => {
    expect(fitReportMaterialsChanged(resume(), resume())).toBe(false);
    expect(
      fitReportMaterialsChanged(
        resume(),
        resume({ skills: [{ name: "TypeScript", provenance: "inferred" }] }),
      ),
    ).toBe(false);
    expect(
      fitReportMaterialsChanged(resume(), resume({ basics: { name: "Hana Smith", label: "SRE" } })),
    ).toBe(true);
    // Order is part of the projection: the first three work entries are the ones the model is handed.
    const two = [
      { name: "Company A Ltd.", position: "Engineer", provenance: "provided" as const },
      { name: "Company B", position: "Engineer", provenance: "provided" as const },
    ];
    expect(
      fitReportMaterialsChanged(resume({ work: two }), resume({ work: [...two].reverse() })),
    ).toBe(true);
  });
});
