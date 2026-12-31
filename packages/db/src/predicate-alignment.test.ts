import {
  assessJobAgainstFrame,
  JOB_POSTING_VERSION,
  type JobFrame,
  type JobPosting,
  jobPostingSchema,
  matchesJobSearchFacets,
  type RemoteWork,
  remoteWithinOfficeModes,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { jobWithinOfficeModes } from "./job-frame";

/** The all-three-modes gap queries no row; the SQL ≡ TS fixture rows are the integration lane's. */

const posting = (overrides: Partial<JobPosting> = {}): JobPosting =>
  jobPostingSchema.parse({
    schemaVersion: JOB_POSTING_VERSION,
    title: "Alignment Fixture",
    description: "Predicate correspondence fixture posting.",
    hiringOrganization: { name: "matchwire" },
    ...overrides,
  });

const frameWith = (overrides: Partial<JobFrame>): JobFrame => ({
  occupations: [],
  locations: [],
  salaryRows: [],
  officeModes: { none: true, hybrid: true, full: true },
  employmentTypes: [],
  ...overrides,
});

/** The facet array lowered to the frame predicate's 3-boolean hand-off. */
const officeModesInput = (modes: readonly RemoteWork[]) => ({
  none: modes.includes("none"),
  hybrid: modes.includes("hybrid"),
  full: modes.includes("full"),
});

describe("office attendance parity between jobWithinOfficeModes and remoteWithinOfficeModes", () => {
  it("correspondence gap: all-3-modes is SQL `undefined` (no condition) while the facet arm is trivially true", () => {
    const allModes: readonly RemoteWork[] = ["none", "hybrid", "full"];
    expect(jobWithinOfficeModes(officeModesInput(allModes))).toBeUndefined();
    for (const remote of [undefined, "none", "hybrid", "full"] as const) {
      expect(remoteWithinOfficeModes(remote, allModes)).toBe(true);
      const doc = posting(remote === undefined ? {} : { remote });
      expect(matchesJobSearchFacets(doc, { officeModes: [...allModes] })).toBe(true);
      // The comparison table represents the same no-condition arm as `no_condition`.
      expect(
        assessJobAgainstFrame(doc, frameWith({ officeModes: officeModesInput(allModes) }))
          .workstyle,
      ).toBe("no_condition");
    }
  });
});
